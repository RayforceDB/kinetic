#!/bin/sh
# Builds the Rayforce shared library the hub stores its database in (src/hub/rdb.ts), from the
# source of the release rayforce.json pins, checked against its commit.
#
#   scripts/rayforce.sh [OUT_DIR] [MARCH]
#
# OUT_DIR defaults to ~/.cache/kinetic/rayforce, where the hub and the tests look for it (or set
# KINETIC_RAYFORCE_LIB). MARCH is the compiler's -march: native for a developer's machine (default),
# x86-64-v2 or armv8-a for what runs elsewhere. Needs git, make and a C compiler (CC, default cc).
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
pin="$root/rayforce.json"
field() { sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p" "$pin"; }
repository=$(field repository) tag=$(field tag) commit=$(field commit)
[ -n "$repository" ] && [ -n "$tag" ] && [ -n "$commit" ] || { echo "rayforce.json needs repository, tag and commit" >&2; exit 1; }
out=${1:-${XDG_CACHE_HOME:-$HOME/.cache}/kinetic/rayforce}
march=${2:-native}
if [ -f "$out/librayforce.so" ] && [ "$(cat "$out/COMMIT" 2>/dev/null)" = "$commit-$march" ]; then
  echo "$out/librayforce.so is $tag ($march) already"; exit 0
fi
src=$(mktemp -d)
trap 'rm -rf "$src"' 0
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" "$repository" "$src"
got=$(git -C "$src" rev-parse HEAD)
[ "$got" = "$commit" ] || { echo "$tag is $got, not $commit as rayforce.json says" >&2; exit 1; }
make -C "$src" --quiet -j"$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)" shared RAY_MARCH="$march" CC="${CC:-cc}" >/dev/null
mkdir -p "$out"
# macOS names it .dylib; here it has one name everywhere.
built="$src/librayforce.so"; [ -f "$built" ] || built="$src/librayforce.dylib"
install -m 644 "$built" "$out/librayforce.so.new"
mv "$out/librayforce.so.new" "$out/librayforce.so"
printf '%s\n' "$commit-$march" > "$out/COMMIT"
echo "built $out/librayforce.so from $tag ($march)"
