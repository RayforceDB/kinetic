#!/bin/sh
set -eu

packaging_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
entry="$packaging_dir/../src/node/kinetic.ts"
hub_entry="$packaging_dir/../src/hub/kinetic-hub.ts"
output_dir="$packaging_dir/dist"

for file in "$entry" "$hub_entry"; do
    if [ ! -f "$file" ]; then
        printf 'Cannot build: expected %s.\n' "${file#"$packaging_dir/../"}" >&2
        exit 1
    fi
done

if command -v sha256sum >/dev/null 2>&1; then
    checksum() { sha256sum "$@"; }
elif command -v shasum >/dev/null 2>&1; then
    checksum() { shasum -a 256 "$@"; }
else
    printf '%s\n' 'Building requires sha256sum or shasum.' >&2
    exit 1
fi

build_dir=$(mktemp -d "$packaging_dir/build.XXXXXX")
trap 'rm -rf "$build_dir"' 0
trap 'exit 1' HUP INT TERM

cd "$packaging_dir/.."
for target in linux-x64-baseline linux-arm64 darwin-x64 darwin-arm64; do
    asset="kinetic-${target%-baseline}"
    bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target="bun-$target" --outfile="$build_dir/$asset" "$entry"
    (cd "$build_dir" && checksum "$asset") >> "$build_dir/SHA256SUMS"
done
# The hub runs on Linux servers. It embeds the public site from site/.
for target in linux-x64-baseline linux-arm64; do
    asset="kinetic-hub-${target%-baseline}"
    bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target="bun-$target" --outfile="$build_dir/$asset" "$hub_entry"
    (cd "$build_dir" && checksum "$asset") >> "$build_dir/SHA256SUMS"
done

mkdir -p "$output_dir"
rm -f "$output_dir/SHA256SUMS"
mv "$build_dir"/kinetic-* "$output_dir/"
mv "$build_dir/SHA256SUMS" "$output_dir/"
printf 'Release files are in %s\n' "$output_dir"
