#!/usr/bin/env bash

set -Eeuo pipefail

code_command="${CODE_COMMAND:-code}"
file_only=0

usage() {
  printf 'Usage: %s [--code-command <command-or-path>] [--file-only]\n' "$(basename -- "$0")"
}

while (($# > 0)); do
  case "$1" in
    --code-command)
      if (($# < 2)); then
        printf 'Missing value for --code-command.\n' >&2
        exit 2
      fi
      code_command="$2"
      shift 2
      ;;
    --file-only)
      file_only=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "${HOME:-}" || "$HOME" != /* ]]; then
  printf 'HOME must be an absolute path.\n' >&2
  exit 1
fi

bundle_root="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
skill_source="$bundle_root/skill/agent-terminal-bridge"
if [[ ! -f "$skill_source/SKILL.md" || ! -f "$skill_source/agents/openai.yaml" ]]; then
  printf 'The bundled Agent Terminal Bridge skill is incomplete.\n' >&2
  exit 1
fi
mcp_source="$bundle_root/mcp/atb-mcp"
if [[ ! -x "$mcp_source" ]]; then
  printf 'The bundled MCP executable is missing or not executable.\n' >&2
  exit 1
fi

vsix_files=()
while IFS= read -r -d '' file; do
  vsix_files+=("$file")
done < <(find "$bundle_root" -maxdepth 1 -type f -name '*.vsix' -print0)
if ((${#vsix_files[@]} != 1)); then
  printf 'The bundle must contain exactly one VSIX file. Found: %s\n' "${#vsix_files[@]}" >&2
  exit 1
fi
vsix_path="${vsix_files[0]}"

if [[ "$code_command" == */* ]]; then
  if [[ ! -x "$code_command" ]]; then
    printf 'VS Code command is not executable: %s\n' "$code_command" >&2
    exit 1
  fi
  code_path="$(cd -P -- "$(dirname -- "$code_command")" && pwd)/$(basename -- "$code_command")"
else
  code_path="$(command -v -- "$code_command" || true)"
  if [[ -z "$code_path" ]]; then
    printf 'VS Code command was not found: %s\n' "$code_command" >&2
    exit 1
  fi
fi

transaction_id="$$-$RANDOM-$RANDOM"
mcp_root="$HOME/.agent-terminal-bridge/bin"
if ((file_only == 0)); then
  mkdir -p -- "$mcp_root"
  mcp_root="$(cd -P -- "$mcp_root" && pwd)"
fi
mcp_destination="$mcp_root/atb-mcp"
mcp_staging="$mcp_root/.atb-mcp.install-$transaction_id"
mcp_backup="$mcp_root/.atb-mcp.backup-$transaction_id"
mcp_activated=0
mcp_clients=()
mcp_kinds=()
mcp_existing=()
mcp_created=()

if ((file_only == 0)); then
  for client_kind in codex claude; do
    client_path="$(command -v -- "$client_kind" || true)"
    [[ -n "$client_path" ]] || continue
    "$client_path" mcp list >/dev/null
    set +e
    if [[ "$client_kind" == codex ]]; then
      registration_output="$("$client_path" mcp get agent-terminal-bridge --json 2>&1)"
    else
      registration_output="$("$client_path" mcp get agent-terminal-bridge 2>&1)"
    fi
    registration_status=$?
    set -e
    if ((registration_status == 0)) && ! grep -F -- "$mcp_destination" <<<"$registration_output" >/dev/null; then
      printf '%s already has a different agent-terminal-bridge MCP registration.\n' "$client_kind" >&2
      exit 1
    fi
    mcp_clients+=("$client_path")
    mcp_kinds+=("$client_kind")
    if ((registration_status == 0)); then
      mcp_existing+=(1)
    else
      mcp_existing+=(0)
    fi
    mcp_created+=(0)
  done
fi

labels=("Codex user skill" "Claude Code user skill")
requested_roots=("$HOME/.agents/skills" "$HOME/.claude/skills")
roots=()
destinations=()
stagings=()
backups=()
activated=(0 0)

assert_owned_path() {
  local path="$1"
  local root="$2"
  local kind="$3"
  local leaf
  leaf="$(basename -- "$path")"
  if [[ "$(dirname -- "$path")" != "$root" ]]; then
    printf 'Refusing to modify a path outside the skill root: %s\n' "$path" >&2
    return 1
  fi
  case "$kind" in
    destination)
      [[ "$leaf" == "agent-terminal-bridge" ]]
      ;;
    transient)
      [[ "$leaf" =~ ^\.agent-terminal-bridge\.(install|backup)-[0-9-]+$ ]]
      ;;
    *)
      return 1
      ;;
  esac
}

for index in "${!requested_roots[@]}"; do
  mkdir -p -- "${requested_roots[$index]}"
  root="$(cd -P -- "${requested_roots[$index]}" && pwd)"
  destination="$root/agent-terminal-bridge"
  staging="$root/.agent-terminal-bridge.install-$transaction_id"
  backup="$root/.agent-terminal-bridge.backup-$transaction_id"
  assert_owned_path "$destination" "$root" destination
  assert_owned_path "$staging" "$root" transient
  assert_owned_path "$backup" "$root" transient
  roots+=("$root")
  destinations+=("$destination")
  stagings+=("$staging")
  backups+=("$backup")
done

path_exists() {
  [[ -e "$1" || -L "$1" ]]
}

remove_owned_path() {
  local path="$1"
  local root="$2"
  local kind="$3"
  assert_owned_path "$path" "$root" "$kind"
  if path_exists "$path"; then
    rm -rf -- "$path"
  fi
}

assert_mcp_path() {
  local path="$1"
  local kind="$2"
  local leaf
  leaf="$(basename -- "$path")"
  [[ "$(dirname -- "$path")" == "$mcp_root" ]] || return 1
  case "$kind" in
    destination) [[ "$leaf" == "atb-mcp" ]] ;;
    transient) [[ "$leaf" =~ ^\.atb-mcp\.(install|backup)-[0-9-]+$ ]] ;;
    *) return 1 ;;
  esac
}

remove_mcp_path() {
  local path="$1"
  local kind="$2"
  assert_mcp_path "$path" "$kind"
  if path_exists "$path"; then
    rm -f -- "$path"
  fi
}

rollback() {
  set +e
  for ((index=${#mcp_clients[@]} - 1; index >= 0; index -= 1)); do
    if [[ "${mcp_created[$index]}" == 1 ]]; then
      if [[ "${mcp_kinds[$index]}" == codex ]]; then
        "${mcp_clients[$index]}" mcp remove agent-terminal-bridge
      else
        "${mcp_clients[$index]}" mcp remove agent-terminal-bridge
      fi
      mcp_created[$index]=0
    fi
  done
  if ((mcp_activated == 1)); then
    remove_mcp_path "$mcp_destination" destination
  fi
  if path_exists "$mcp_backup"; then
    mv -- "$mcp_backup" "$mcp_destination"
  fi
  remove_mcp_path "$mcp_staging" transient
  for index in "${!roots[@]}"; do
    if [[ "${activated[$index]}" == 1 ]]; then
      remove_owned_path "${destinations[$index]}" "${roots[$index]}" destination
    fi
    if path_exists "${backups[$index]}"; then
      mv -- "${backups[$index]}" "${destinations[$index]}"
    fi
    remove_owned_path "${stagings[$index]}" "${roots[$index]}" transient
  done
}

handle_failure() {
  local status=$?
  trap - ERR INT TERM
  rollback
  exit "$status"
}

handle_signal() {
  trap - ERR INT TERM
  rollback
  exit 130
}

trap handle_failure ERR
trap handle_signal INT TERM

if ((file_only == 0)); then
  assert_mcp_path "$mcp_destination" destination
  assert_mcp_path "$mcp_staging" transient
  assert_mcp_path "$mcp_backup" transient
  cp -- "$mcp_source" "$mcp_staging"
  chmod 755 -- "$mcp_staging"
  [[ "$($mcp_staging --version)" == agent-terminal-bridge-mcp\ * ]]
  if path_exists "$mcp_destination"; then
    mv -- "$mcp_destination" "$mcp_backup"
  fi
  mv -- "$mcp_staging" "$mcp_destination"
  mcp_activated=1
  for index in "${!mcp_clients[@]}"; do
    [[ "${mcp_existing[$index]}" == 0 ]] || continue
    mcp_created[$index]=1
    if [[ "${mcp_kinds[$index]}" == codex ]]; then
      "${mcp_clients[$index]}" mcp add agent-terminal-bridge -- "$mcp_destination"
    else
      "${mcp_clients[$index]}" mcp add --transport stdio --scope user \
        agent-terminal-bridge -- "$mcp_destination"
    fi
  done
fi

for index in "${!roots[@]}"; do
  mkdir -- "${stagings[$index]}"
  cp -a -- "$skill_source/." "${stagings[$index]}/"
  if [[ ! -f "${stagings[$index]}/SKILL.md" ]]; then
    printf '%s staging validation failed.\n' "${labels[$index]}" >&2
    false
  fi
  if path_exists "${destinations[$index]}"; then
    mv -- "${destinations[$index]}" "${backups[$index]}"
  fi
  mv -- "${stagings[$index]}" "${destinations[$index]}"
  activated[$index]=1
done

printf 'Installing VS Code extension from %s...\n' "$(basename -- "$vsix_path")"
"$code_path" --install-extension "$vsix_path" --force

trap - ERR INT TERM
for index in "${!roots[@]}"; do
  if ! remove_owned_path "${backups[$index]}" "${roots[$index]}" transient; then
    printf 'Warning: could not remove backup path: %s\n' "${backups[$index]}" >&2
  fi
done
if ((file_only == 0)); then
  remove_mcp_path "$mcp_backup" transient
fi

printf '\nAgent Terminal Bridge was installed successfully.\n'
printf 'Extension: %s\n' "$(basename -- "$vsix_path")"
for index in "${!roots[@]}"; do
  printf '%s: %s\n' "${labels[$index]}" "${destinations[$index]}"
done
if ((file_only == 1)); then
  printf 'MCP: skipped by --file-only\n'
else
  printf 'MCP executable: %s\n' "$mcp_destination"
  if ((${#mcp_clients[@]} == 0)); then
    printf 'Warning: Codex and Claude Code were not found; MCP was not registered.\n' >&2
  fi
fi
printf 'Restart Codex or Claude Code if the skill does not appear immediately.\n'
