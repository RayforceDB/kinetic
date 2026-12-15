#!/bin/bash
# Linux: drive the node's guided setup in a real terminal, as the container runs it, with a
# signed-in stand-in for claude and a hub that cannot be reached.
set -eu
src=$(cd "$(dirname "$0")/.." && pwd)/src/node/kinetic.ts
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/bin"
printf '#!/bin/sh\n[ "$*" = "auth status --json" ] && echo "{\\"loggedIn\\":true}"\n' > "$root/bin/claude"
chmod +x "$root/bin/claude"
bun=$(command -v bun)
(sleep 1; printf '\r'; sleep 2) | timeout 20 script -qec "stty rows 30 cols 100; HOME='$root' KINETIC_HUB=http://127.0.0.1:9 KINETIC_CLAUDE='$root/bin/claude' '$bun' '$src' first-run" /dev/null > "$root/screen" || true
grep -q '✓ Claude is signed in.' "$root/screen"
grep -q 'Sign-in did not finish: cannot reach the hub' "$root/screen"
HOME="$root" KINETIC_SOCKET="$root/none.sock" "$bun" "$src" dashboard 2>&1 | grep -q 'Kinetic is not running'
echo 'PTY: guided setup and dashboard without a node passed'
