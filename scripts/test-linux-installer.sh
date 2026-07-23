#!/usr/bin/env bash

set -Eeuo pipefail

script_directory="$(cd -P -- "$(dirname -- "$0")" && pwd)"
package_version="$(node -p "require(process.argv[1]).version" "$script_directory/../package.json")"

if (($# != 1)); then
  printf 'Usage: %s <linux-bundle.tar.gz>\n' "$(basename -- "$0")" >&2
  exit 2
fi

archive="$(cd -P -- "$(dirname -- "$1")" && pwd)/$(basename -- "$1")"
if [[ ! -f "$archive" ]]; then
  printf 'Linux bundle was not found: %s\n' "$archive" >&2
  exit 1
fi

temporary_root="$(mktemp -d)"
cleanup() {
  if [[ -n "$temporary_root" && -d "$temporary_root" ]]; then
    rm -rf -- "$temporary_root"
  fi
}
trap cleanup EXIT

extract_root="$temporary_root/extracted"
mkdir -- "$extract_root"
tar -xzf "$archive" -C "$extract_root"

bundle_directories=()
while IFS= read -r -d '' directory; do
  bundle_directories+=("$directory")
done < <(find "$extract_root" -mindepth 1 -maxdepth 1 -type d -print0)
if ((${#bundle_directories[@]} != 1)); then
  printf 'Expected one bundle directory, found: %s\n' "${#bundle_directories[@]}" >&2
  exit 1
fi
bundle_root="${bundle_directories[0]}"
installer="$bundle_root/install.sh"
if [[ ! -x "$installer" ]]; then
  printf 'install.sh is not executable in the Linux archive.\n' >&2
  exit 1
fi
mcp_executable="$bundle_root/mcp/atb-mcp"
if [[ ! -x "$mcp_executable" ]]; then
  printf 'Bundled MCP executable is not executable.\n' >&2
  exit 1
fi
if [[ "$($mcp_executable --version)" != "agent-terminal-bridge-mcp $package_version" ]]; then
  printf 'Bundled MCP version is invalid.\n' >&2
  exit 1
fi

fake_code="$temporary_root/code"
cat > "$fake_code" <<'SCRIPT'
#!/usr/bin/env bash
printf '%s\n' "$@" >> "${FAKE_CODE_LOG:?}"
exit "${FAKE_CODE_EXIT:-0}"
SCRIPT
chmod +x "$fake_code"

mcp_log="$temporary_root/mcp.log"
for client in codex claude; do
  fake_client="$temporary_root/$client"
  cat > "$fake_client" <<'SCRIPT'
#!/usr/bin/env bash
if [[ "$1" == mcp && "$2" == list ]]; then
  exit 0
fi
if [[ "$1" == mcp && "$2" == get ]]; then
  exit 1
fi
printf '%s %s\n' "$(basename -- "$0")" "$*" >> "${FAKE_MCP_LOG:?}"
exit 0
SCRIPT
  chmod +x "$fake_client"
done

test_home="$temporary_root/home"
mkdir -- "$test_home"
code_log="$temporary_root/code.log"
HOME="$test_home" PATH="$temporary_root:$PATH" FAKE_CODE_LOG="$code_log" FAKE_MCP_LOG="$mcp_log" \
  "$installer" --code-command "$fake_code"

for destination in \
  "$test_home/.agents/skills/agent-terminal-bridge" \
  "$test_home/.claude/skills/agent-terminal-bridge"; do
  test -f "$destination/SKILL.md"
  if [[ "$(cat "$bundle_root/skill/agent-terminal-bridge/SKILL.md")" != "$(cat "$destination/SKILL.md")" ]]; then
    printf 'Installed skill content differs at %s.\n' "$destination" >&2
    exit 1
  fi
done
grep -Fx -- "--install-extension" "$code_log" >/dev/null
grep -Fx -- "--force" "$code_log" >/dev/null
grep -F -- "codex mcp add agent-terminal-bridge -- $test_home/.agent-terminal-bridge/bin/atb-mcp" "$mcp_log" >/dev/null
grep -F -- "claude mcp add --transport stdio --scope user agent-terminal-bridge -- $test_home/.agent-terminal-bridge/bin/atb-mcp" "$mcp_log" >/dev/null
installed_mcp="$test_home/.agent-terminal-bridge/bin/atb-mcp"
test -x "$installed_mcp"
cmp -- "$bundle_root/mcp/atb-mcp" "$installed_mcp"

for destination in \
  "$test_home/.agents/skills/agent-terminal-bridge" \
  "$test_home/.claude/skills/agent-terminal-bridge"; do
  rm -rf -- "$destination"
  mkdir -- "$destination"
  printf 'preserve-on-rollback\n' > "$destination/original-marker"
done

set +e
HOME="$test_home" PATH="$temporary_root:$PATH" FAKE_CODE_LOG="$code_log" \
  FAKE_MCP_LOG="$mcp_log" FAKE_CODE_EXIT=23 \
  "$installer" --code-command "$fake_code"
failure_status=$?
set -e
if [[ "$failure_status" != 23 ]]; then
  printf 'Expected fake VS Code failure status 23, got %s.\n' "$failure_status" >&2
  exit 1
fi

for skill_root in "$test_home/.agents/skills" "$test_home/.claude/skills"; do
  destination="$skill_root/agent-terminal-bridge"
  test -f "$destination/original-marker"
  if [[ -f "$destination/SKILL.md" ]]; then
    printf 'Rollback did not restore the original skill at %s.\n' "$destination" >&2
    exit 1
  fi
  if find "$skill_root" -mindepth 1 -maxdepth 1 -name '.agent-terminal-bridge.*' -print -quit | grep -q .; then
    printf 'Rollback left a transient directory in %s.\n' "$skill_root" >&2
    exit 1
  fi
done
cmp -- "$bundle_root/mcp/atb-mcp" "$installed_mcp"
grep -F -- "codex mcp remove agent-terminal-bridge" "$mcp_log" >/dev/null
grep -F -- "claude mcp remove agent-terminal-bridge" "$mcp_log" >/dev/null
if find "$test_home/.agent-terminal-bridge/bin" -mindepth 1 -maxdepth 1 \
    -name '.atb-mcp.*' -print -quit | grep -q .; then
  printf 'Rollback left a transient MCP executable.\n' >&2
  exit 1
fi

file_only_home="$temporary_root/file-only-home"
mkdir -- "$file_only_home"
file_only_log="$temporary_root/file-only-code.log"
HOME="$file_only_home" PATH="$temporary_root:$PATH" FAKE_CODE_LOG="$file_only_log" \
  FAKE_MCP_LOG="$mcp_log" "$installer" --file-only --code-command "$fake_code"
if [[ -e "$file_only_home/.agent-terminal-bridge/bin/atb-mcp" ]]; then
  printf -- '--file-only unexpectedly installed the MCP executable.\n' >&2
  exit 1
fi

printf 'Linux installer install and rollback tests passed.\n'
