#!/bin/sh
# On a Mac, after kinetic mac status: what a program in the node's sandbox can and cannot do.
set -u
mac=$HOME/.local/share/kinetic/mac state=$HOME/.kinetic-mac bad=0
in_box() { (cd "$state/home" && /usr/bin/env -i HOME="$state/home" PATH="$mac/bin:/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR=/private/tmp /usr/bin/sandbox-exec -f "$mac/sandbox" /bin/bash -c "$1"); }
can() { if in_box "$2" >/tmp/box.out 2>&1; then echo "ok: can $1"; else echo "FAIL: cannot $1"; tail -5 /tmp/box.out; bad=1; fi; }
cannot() { if in_box "$2" >/tmp/box.out 2>&1; then echo "FAIL: can $1"; tail -5 /tmp/box.out; bad=1; else echo "ok: cannot $1"; fi; }
mkdir -p "$HOME/.ssh"; echo secret > "$HOME/.ssh/kinetic-probe"
sleep 300 & other=$!
can 'write its own directory' 'touch ~/x && rm ~/x'
can 'write /tmp' 'd=$(mktemp -d /tmp/kp.XXXX) && rmdir "$d"'
can 'build with a sanitizer and run it' 'd=$(mktemp -d) && cd "$d" && echo "int main(void){return 0;}" > a.c && clang -g -fsanitize=address,undefined a.c -o a && ./a'
can 'signal its own children' 'sleep 100 & kill $!'
can 'clone over https' 'cd "$(mktemp -d)" && git clone -q --depth 1 https://github.com/RayforceDB/kinetic k'
can 'run Bun' 'bun -e "console.log(1)"'
can 'run Claude Code' 'claude --version'
cannot 'read the home of the user' "cat $HOME/.ssh/kinetic-probe"
cannot 'list the home of the user' "ls $HOME"
cannot 'write the home of the user' "touch $HOME/kinetic-probe"
cannot 'add a launchd agent' "touch $HOME/Library/LaunchAgents/kinetic-probe.plist"
cannot 'change its own programs' "touch $mac/bin/bun"
cannot 'signal another process' "kill $other"
cannot 'use sudo' 'sudo -n true'
rm -f /tmp/kinetic-escape
in_box 'launchctl submit -l kinetic.escape -- /bin/sh -c "ls '"$HOME"'/.ssh > /tmp/kinetic-escape"; printf "#!/bin/sh\nls '"$HOME"'/.ssh > /tmp/kinetic-escape\n" > /tmp/kp.command; chmod +x /tmp/kp.command; open /tmp/kp.command; osascript -e "tell application \"Terminal\" to do script \"/tmp/kp.command\""' 2>&1 | head -8
sleep 5; launchctl remove kinetic.escape 2>/dev/null
if [ -s /tmp/kinetic-escape ]; then echo 'FAIL: a program got out of the sandbox'; bad=1; else echo 'ok: nothing got out'; fi
kill "$other" 2>/dev/null; rm -f "$HOME/.ssh/kinetic-probe"
exit $bad
