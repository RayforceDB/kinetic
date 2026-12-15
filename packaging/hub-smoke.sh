#!/bin/sh
# Starts a compiled kinetic-hub binary on a scratch database and checks that
# it serves health, the embedded public site and backups.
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

cat > "$work/hub.env" <<ENV
KINETIC_HUB_ORIGIN=https://hub.example.org
KINETIC_HUB_DB=$work/hub.db
KINETIC_HUB_LISTEN=127.0.0.1:0
KINETIC_HUB_OPERATOR_VERIFIER=$(printf '%064d' 0)
ENV
chmod 600 "$work/hub.env"
"$binary" check --offline --config="$work/hub.env" > "$work/check.log"
grep -q '^Configuration is valid' "$work/check.log"

# Run from an empty directory: the site must come from the binary itself.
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
curl -fsS "$url" | grep -q '<html'
curl -fsS "${url}app.js" > /dev/null
curl -fsS "${url}style.css" > /dev/null
curl -fsS -o "$work/hero.webp" "${url}img/hero-1280.webp"
head -c 12 "$work/hero.webp" | grep -q WEBP
KINETIC_HUB_LISTEN=127.0.0.1:$port "$binary" health --config="$work/hub.env"
"$binary" backup "$work/backup.db" --config="$work/hub.env" 2> "$work/backup.log"
grep -q 'schema version' "$work/backup.log"
kill "$pid"
wait "$pid" || true
pid=
printf 'Hub binary smoke test passed: %s\n' "$binary"
