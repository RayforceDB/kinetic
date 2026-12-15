#!/bin/sh
# kinetic-install PACKAGE...: installs Debian packages in the node container (sudo apt-get install)
# and records them in ~/.kinetic/packages.txt, so a new container (a new image, kinetic up after
# kinetic down) installs them again before the node takes work: kinetic-install --restore, which
# the node runs at start. The node reports them to its hub as pkg:NAME, so a task may require one.
set -eu

state=${KINETIC_STATE:-${HOME:?}/.kinetic}
list="$state/packages.txt"
lists=${KINETIC_APT_LISTS:-/var/lib/apt/lists}

usage() { echo 'Usage: kinetic-install PACKAGE...   (or --restore: install what packages.txt lists and is missing)' >&2; exit 2; }
installed() { dpkg-query -W -f='${db:Status-Abbrev}' "$1" 2>/dev/null | grep -q '^ii'; }
# The image ships without package lists; the first install of a container fetches them.
update() { ls "$lists"/*_Packages >/dev/null 2>&1 || ls "$lists"/*_Packages.* >/dev/null 2>&1 || sudo apt-get update; }

restore=
if [ "${1:-}" = --restore ]; then
    restore=1; shift
    [ "$#" -eq 0 ] || usage
    [ -f "$list" ] || exit 0
    # shellcheck disable=SC2046
    set -- $(grep -E '^[a-z0-9][a-z0-9+.-]*$' "$list" | sort -u)
    missing=
    for p in "$@"; do installed "$p" || missing="$missing $p"; done
    # shellcheck disable=SC2086
    set -- $missing
    [ "$#" -gt 0 ] || exit 0
fi
[ "$#" -gt 0 ] || usage
for p in "$@"; do
    case "$p" in -*) usage ;; esac
    printf '%s\n' "$p" | grep -Eq '^[a-z0-9][a-z0-9+.-]*$' || { echo "kinetic-install: not a package name: $p" >&2; exit 2; }
done
update
sudo apt-get install -y --no-install-recommends "$@"
[ -n "$restore" ] && exit 0
mkdir -p "$state"
touch "$list"
for p in "$@"; do grep -Fxq "$p" "$list" || printf '%s\n' "$p" >> "$list"; done
