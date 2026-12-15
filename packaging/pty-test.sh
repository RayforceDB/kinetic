#!/bin/bash
# Linux: test the standalone client without Bun, git or actual provider logins.
set -eu
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
cp "$1" "$root/kinetic"
printf '#!/bin/sh\n[ "$*" = "auth status" ]\n' > "$root/claude"
chmod +x "$root/claude"
run(){
 (sleep .4; for key in "$@" q; do printf %s "$key"; sleep .18; done) | timeout 10 script -qec "stty rows 26 cols 96; HOME='$root' PATH='$root' '$root/kinetic' dashboard" /dev/null > "$root/screen"
 grep -qi claude "$root/screen"
}
status(){ HOME="$root" PATH="$root" "$root/kinetic" status; }
run a + p
status | grep 'claude: limit 2, held 0'
run p
status | grep 'claude: limit 0, held 0'
run p -
status | grep 'claude: limit 1, held 0'
run r r p
status | grep 'claude: limit 0, held 0'
echo 'PTY: add, edit, pause, resume, revoke and restart passed'
