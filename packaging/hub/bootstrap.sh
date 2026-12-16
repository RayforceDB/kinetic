#!/bin/bash
# Run once as the stopped hub's service account, from a trusted source tree.
set -euo pipefail
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin
fail() { echo "bootstrap: $*" >&2; exit 1; }
[[ $(uname -s) == Linux && $EUID != 0 ]] || fail 'requires an unprivileged Linux user'
[[ $# == 1 && $1 == /* ]] || fail 'usage: bootstrap.sh /absolute/private/state-directory'
state=$(realpath -e -- "$1")
[[ -d $state && -O $state && -w $state && $(stat -c %a "$state") == 700 ]] || fail 'state must be writable, owned by this user and mode 0700'
[[ -x /usr/local/bin/bun && -x /usr/bin/git && -x /usr/bin/flock ]] || fail 'missing system Bun, git or flock'
root=$state/managed
[[ ! -e $root && ! -L $root ]] || fail 'managed state already exists'

git_local() {
  env -i PATH=/usr/bin:/bin HOME=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    GIT_ALLOW_PROTOCOL=file GIT_NO_REPLACE_OBJECTS=1 /usr/bin/git -c core.hooksPath=/dev/null "$@"
}
[[ -z $(git_local rev-parse --show-prefix) && -f src/hub/managed.ts && -f src/hub/supervisor.ts ]] || fail 'run from a complete Kinetic repository root'
dirty=$(git_local status --porcelain --ignored --untracked-files=all)
[[ -z $dirty ]] || fail 'use a clean checkout, without even ignored files'
sha=$(git_local rev-parse --verify HEAD)
[[ $sha =~ ^[0-9a-f]{40}$ ]] || fail 'expected a full SHA-1 commit'

# Build independently of the seed's Git metadata, config and object store.
tmp=$(mktemp -d "$state/.bootstrap.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
release=$tmp/releases/$sha
mkdir -p "$release"
git_local -C "$release" init -q --template= --initial-branch=main
git_local -C "$release" fetch -q --no-tags --no-recurse-submodules "$PWD" HEAD
[[ $(git_local -C "$release" rev-parse FETCH_HEAD) == "$sha" ]] || fail 'source changed during bootstrap'
git_local -C "$release" checkout -q --detach "$sha"
dirty=$(git_local -C "$release" status --porcelain --ignored)
[[ -z $dirty && -s $release/src/hub/managed.ts && -s $release/src/hub/supervisor.ts && -s $release/src/hub/kinetic-hub.ts && -s $release/board/index.html ]] || fail 'incomplete checkout'
printf '%s\n' "$sha" > "$tmp/initial"
ln -s "releases/$sha" "$tmp/bootstrap"
mv -Tn -- "$tmp" "$root"
[[ ! -d $tmp ]] || fail 'managed state already exists'
trap - EXIT
echo "Seeded $root at $sha"
