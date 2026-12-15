#!/bin/bash
# Linux: drive the node's full-screen setup and dashboard in a real terminal, as the container runs
# them, with a signed-in stand-in for claude and a hub that cannot be reached.
set -eu
src=$(cd "$(dirname "$0")/.." && pwd)/src/node/kinetic.ts
root=$(mktemp -d)
node_pid=
trap '[ -z "$node_pid" ] || kill "$node_pid" 2>/dev/null || true; rm -rf "$root"' EXIT
mkdir -p "$root/bin" "$root/home/.kinetic"
printf '#!/bin/sh\n[ "$*" = "auth status --json" ] && echo "{\\"loggedIn\\":true}"\n' > "$root/bin/claude"
chmod +x "$root/bin/claude"
bun=$(command -v bun)
env="HOME='$root/home' KINETIC_HUB=http://127.0.0.1:9 KINETIC_CLAUDE='$root/bin/claude' KINETIC_SOCKET='$root/node.sock' COLORTERM=truecolor TERM=xterm-256color"
# Keys go in slowly, as typed: the screen reads them in raw mode.
tui() { keys=$1; shift; (for k in $keys; do sleep 1.5; printf "$k"; done; sleep 1.5) | timeout 40 script -qec "stty rows 32 cols 110; $env '$bun' '$src' $*" /dev/null > "$root/raw" || true
 # Colours apart, the text as drawn.
 sed 's/\x1b\[[0-9;]*m//g' "$root/raw" > "$root/screen"; }

# 1. Welcome, then GitHub: the hub cannot be reached, which the screen says; q stops.
tui '\r \r q'  first-run
grep -q 'K I N E T I C' "$root/screen"
grep -q 'Sign-in did not finish: cannot reach the hub' "$root/screen"
grep -q 'Setup stopped' "$root/screen"

# 2. Paired already: the agents step, where Space turns the signed-in stand-in Claude Code on.
HOME="$root/home" "$bun" -e "
 const {Database}=require('bun:sqlite');const {generateKeyPairSync}=require('node:crypto');const {writeFileSync}=require('node:fs');
 const db=new Database(process.env.HOME+'/.kinetic/node.db',{create:true});
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 writeFileSync(process.env.HOME+'/.kinetic/node.key',privateKey.export({format:'pem',type:'pkcs8'}).toString(),{mode:0o600});
 db.run('CREATE TABLE IF NOT EXISTS device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL,login TEXT,hub TEXT)');
 db.run('INSERT OR REPLACE INTO device VALUES(1,?,?,1,?,?)',['a',publicKey.export({format:'der',type:'spki'}).toString('base64'),'octocat','http://127.0.0.1:9']);"
tui '\r \x20 q' first-run
grep -q 'YOUR AGENTS' "$root/screen"
grep -q 'Claude Code' "$root/screen"
grep -q '✓ signed in' "$root/screen"
grep -q '■ Claude Code' "$root/screen"

# 3. The dashboard of a background node is interactive: + and P reach the node, which applies them.
HOME="$root/home" "$bun" -e "
 const {Database}=require('bun:sqlite');const db=new Database(process.env.HOME+'/.kinetic/node.db');
 db.run('CREATE TABLE IF NOT EXISTS node_settings(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 0,agents INTEGER NOT NULL DEFAULT 1,paused INTEGER NOT NULL DEFAULT 0,quota_until INTEGER,background INTEGER NOT NULL DEFAULT 1)');
 db.run('INSERT OR REPLACE INTO node_settings(id,enabled,agents) VALUES(1,1,1)');"
eval "$env '$bun' '$src' run" > "$root/node.log" 2>&1 &
node_pid=$!
for _ in $(seq 50); do [ -S "$root/node.sock" ] && break; sleep 0.2; done
tui '+ p q' dashboard
grep -q 'Up to 2 at once' "$root/screen"
grep -q 'Paused' "$root/screen"
HOME="$root/home" KINETIC_SOCKET="$root/node.sock" "$bun" "$src" status | grep -q 'up to 2 at once · not taking work: paused'
grep -q 'Up to 2 at once' "$root/node.log"
kill "$node_pid"; wait "$node_pid" 2>/dev/null || true; node_pid=

# 4. kinetic agents login: a sign-in that worked turns the agent on, unless it was turned off on purpose.
HOME="$root/home" "$bun" -e "
 const {Database}=require('bun:sqlite');new Database(process.env.HOME+'/.kinetic/node.db').run(\"UPDATE node_agents SET enabled=0 WHERE name='claude'\");"
tui '' agents login claude
grep -q 'Claude Code is signed in and on' "$root/screen"
HOME="$root/home" "$bun" "$src" agents | grep -q '● claude'
HOME="$root/home" "$bun" "$src" agents disable claude >/dev/null
tui '' agents login claude
grep -q 'stays off as you turned it off' "$root/screen"

HOME="$root/home" KINETIC_SOCKET="$root/none.sock" "$bun" "$src" dashboard 2>&1 | grep -q 'Kinetic is not running'
echo 'PTY: setup (welcome, GitHub, agents), an interactive dashboard on a background node, agents login, and no node passed'
