#!/usr/bin/env bash

set -Eeuo pipefail

code_command="${CODE_COMMAND:-code}"

usage() {
  printf 'Usage: %s [--code-command <command-or-path>]\n' "$(basename -- "$0")"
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

rollback() {
  set +e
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

printf '\nAgent Terminal Bridge was installed successfully.\n'
printf 'Extension: %s\n' "$(basename -- "$vsix_path")"
for index in "${!roots[@]}"; do
  printf '%s: %s\n' "${labels[$index]}" "${destinations[$index]}"
done
printf 'Restart Codex or Claude Code if the skill does not appear immediately.\n'
