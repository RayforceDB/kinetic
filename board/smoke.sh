#!/bin/sh
# Runs a board image as a hub's compose file does and checks what it serves: sh board/smoke.sh IMAGE
set -eu
image=$1
name="kinetic-board-smoke-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' 0
trap 'exit 1' HUP INT TERM
docker run -d --name "$name" --read-only --tmpfs /tmp --tmpfs /data --tmpfs /config -p 127.0.0.1::8080 "$image" >/dev/null
url="http://$(docker port "$name" 8080/tcp | head -n 1)"
for _ in $(seq 50); do curl -fsS "$url/build.json" >/dev/null 2>&1 && break; sleep 0.2; done
fail() { printf 'Board smoke test: %s\n' "$*" >&2; docker logs "$name" >&2; exit 1; }
# head PATH NAME: one header of the answer, as a browser asks.
head() { curl -sS -o /dev/null -D - -H 'accept-encoding: br' "$url$1" | tr -d '\r' | awk -v h="$2:" 'tolower($1) == h { sub(/^[^ ]* /, ""); print }'; }
code() { curl -sS -o /dev/null -w '%{http_code}' "$url$1"; }
curl -fsS "$url/build.json" | grep -Eq '^\{"build":"[0-9a-f]{16}"' || fail 'no build.json'
page=$(curl -fsS "$url/")
case "$page" in *'<div id="root">'*) ;; *) fail 'no page at /' ;; esac
for view in /t/1 /p/octo/pro.ject /roles/review/in/octo/a.b; do [ "$(curl -fsS "$url$view")" = "$page" ] || fail "$view is not the page"; done
script=$(printf '%s' "$page" | sed -n 's/.*src="\(\/assets\/[^"]*\.js\)".*/\1/p')
[ -n "$script" ] || fail 'the page names no script'
[ "$(head "$script" content-encoding)" = br ] || fail 'the script is not compressed'
case "$(head "$script" cache-control)" in *immutable*) ;; *) fail 'the script is not kept for good' ;; esac
for fresh in / /build.json /sw.js; do [ "$(head "$fresh" cache-control)" = no-cache ] || fail "$fresh may come from a cache"; done
for gone in /assets/none.js /app.js; do [ "$(code "$gone")" = 404 ] || fail "$gone is not missing"; done
printf 'Board image smoke test passed: %s\n' "$image"
