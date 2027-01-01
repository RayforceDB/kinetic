#!/bin/sh
# Starts a compiled kinetic-hub binary on a scratch database and checks that
# it serves health, a board's directory, web sign-in, the REST API, the bus, MCP,
# GitHub webhooks, its operator commands and backups.
# Usage: sh packaging/hub-smoke.sh path/to/kinetic-hub [expected-version]
set -eu

binary=$1
case $binary in /*) ;; *) binary=$PWD/$binary ;; esac
work=$(mktemp -d)
pid=
cleanup() {
    [ -z "$pid" ] || kill "$pid" 2>/dev/null || true
    rm -rf "$work"
}
trap cleanup 0
trap 'exit 1' HUP INT TERM

if [ "$#" -gt 1 ]; then
    [ "$("$binary" --version)" = "$2" ] || { printf 'Expected version %s\n' "$2" >&2; exit 1; }
fi

# A built board, as little of it as this needs (the board's own checks: .github/workflows/board.yml).
mkdir -p "$work/board/assets"
printf '<div id="root"></div>\n' > "$work/board/index.html"
printf '{"build":"smoke"}\n' > "$work/board/build.json"
printf 'let a;\n' > "$work/board/assets/index-a.js"
cat > "$work/hub.env" <<ENV
KINETIC_HUB_ORIGIN=https://hub.example.org
KINETIC_HUB_DB=$work/hub.db
KINETIC_HUB_LISTEN=127.0.0.1:0
KINETIC_HUB_OPERATOR_VERIFIER=$(printf '%064d' 0)
KINETIC_HUB_GITHUB_WEBHOOK_SECRET=smoke-test-webhook-secret
KINETIC_HUB_RELEASE_CHECK=false
KINETIC_HUB_BOARD=$work/board
ENV
chmod 600 "$work/hub.env"
"$binary" check --offline --config="$work/hub.env" > "$work/check.log"
grep -q '^Configuration is valid' "$work/check.log"

# Run from a directory of its own: nothing may come from a checkout.
(cd "$work" && exec "$binary" --config="$work/hub.env" > "$work/out.log" 2> "$work/err.log") &
pid=$!
url=
for _ in $(seq 50); do
    url=$(sed -n 's/.*"listening":"\(http:[^"]*\)".*/\1/p' "$work/err.log")
    [ -n "$url" ] && break
    sleep 0.2
done
[ -n "$url" ] || { cat "$work/err.log" >&2; exit 1; }
port=${url##*:}
port=${port%/}

curl -fsS "${url}healthz" | grep -qx '{"ok":true}'
curl -fsS "$url" | grep -q '<div id="root">'
# The board's client routes serve the same page, under the board's policy.
curl -fsS "${url}t/1" | grep -q '<div id="root">'
curl -fsS -D "$work/headers" -o /dev/null "${url}p/octo/project"
grep -qi "^content-security-policy: default-src 'none';.*connect-src 'self' wss://hub.example.org;" "$work/headers"
curl -fsS -D "$work/headers" -o /dev/null "${url}assets/index-a.js"
grep -qi '^cache-control: .*immutable' "$work/headers"
# Web sign-in is off without a client secret; the board then is read-only.
curl -fsS "${url}auth/session" | grep -qx '{"signIn":false,"user":null}'
[ "$(curl -s -o /dev/null -w '%{http_code}' "${url}auth/github")" = 404 ]
KINETIC_HUB_LISTEN=127.0.0.1:$port "$binary" health --config="$work/hub.env"

# REST: stats and public rooms.
curl -fsS "${url}api/v1/stats" | grep -q '"work":{'
curl -fsS "${url}api/v1/rooms" | grep -q '"#lobby"'
# The bus refuses a plain request: it needs a WebSocket upgrade.
[ "$(curl -s -o /dev/null -w '%{http_code}' "${url}bus/v1")" = 426 ]
# The bus greets a WebSocket client with hello.
bun -e "const w=new WebSocket('ws://127.0.0.1:$port/bus/v1');w.onmessage=e=>{const m=JSON.parse(e.data);process.exit(m.method==='hello'&&m.params.protocol==='kinetic.bus.v1'?0:1)};setTimeout(()=>process.exit(2),5000)"
# Webhooks: an unsigned delivery is refused, a signed ping is accepted.
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'x-github-event: ping' --data '{}' "${url}github/webhook")" = 401 ]
signature=$(printf '{}' | openssl dgst -sha256 -hmac smoke-test-webhook-secret | sed 's/^.* //')
curl -fsS -X POST -H 'x-github-event: ping' -H "x-hub-signature-256: sha256=$signature" --data '{}' "${url}github/webhook" | grep -q '"ok":true'
# Operator commands against the live database, and MCP with the token they make.
KINETIC_HUB_LISTEN=127.0.0.1:$port "$binary" role list --config="$work/hub.env" | grep -q '^review'
token=$(KINETIC_HUB_LISTEN=127.0.0.1:$port "$binary" token create smoke --config="$work/hub.env" 2>/dev/null)
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' --data '{}' "${url}mcp")" = 401 ]
curl -fsS -X POST -H 'content-type: application/json' -H "authorization: Bearer $token" \
    --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' "${url}mcp" | grep -q '"tasks_list"'
KINETIC_HUB_LISTEN=127.0.0.1:$port "$binary" waiting --config="$work/hub.env" 2>&1 | grep -q 'Nothing is waiting'
"$binary" backup "$work/backup" --config="$work/hub.env" 2> "$work/backup.log"
grep -q '^Backed up .*generation' "$work/backup.log"
[ -f "$work/backup/CURRENT" ]
kill "$pid"
wait "$pid" || true
pid=
printf 'Hub binary smoke test passed: %s\n' "$binary"
