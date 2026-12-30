#!/bin/sh
# On a Mac: launchd starts the node, the host command sees it, stops it and leaves nothing. An
# unpaired node says so and stops, so launchd keeps starting it: restarting counts as started.
set -u
mac=$HOME/.local/share/kinetic/mac
export KINETIC_NATIVE=1
eval "$(sed '/^command=\${1:-}/,$d' packaging/node/kinetic)"
self_path() { printf '%s/packaging/node/kinetic' "$PWD"; }
native_start || { echo 'FAIL: did not start'; exit 1; }
echo; sleep 8
echo "status: $(status_of), image: $(native container inspect --format '{{.Config.Image}}' x), runs: $(native container inspect --format '{{.RestartCount}}' x)"
cat "$mac/node.log"
[ -n "$(status_of)" ] || { echo 'FAIL: not loaded'; exit 1; }
[ -s "$mac/node.log" ] || { echo 'FAIL: it said nothing'; exit 1; }
stop_node
[ -z "$(status_of)" ] && [ ! -f "$(node_plist)" ] || { echo 'FAIL: still there'; exit 1; }
echo 'ok: started and stopped'
