#!/bin/sh
# Whether a kinetic-lead image runs, as docker-compose.yml runs it: its own Claude Code starts, a token is kept in the
# volume, and without a sign-in or a hub it says so and fails.
set -eu
image=$1
volume=kinetic-lead-smoke-$$
trap 'docker volume rm -f "$volume" >/dev/null' EXIT
run() { docker run --rm -i --init --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges -v "$volume:/state" -e KINETIC_LEAD_HUB=https://127.0.0.1:9 "$image" "$@"; }
if echo nonsense | run token 2>/dev/null; then echo "took a token that is none"; exit 1; fi
echo kht_smoke-test-0123456789abcdef | run token
if out=$(run check 2>&1); then echo "check passed without a sign-in"; exit 1; fi
echo "$out"
echo "$out" | grep -q 'not signed in'
echo "$out" | grep -q 'the hub:'
if echo "$out" | grep -q 'kht_smoke'; then echo "the token was said"; exit 1; fi
