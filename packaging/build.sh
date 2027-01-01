#!/bin/sh
set -eu

# Release files:
#   kinetic                 the host wrapper (POSIX sh) that runs the node in a container
#   kinetic-node.tar.gz     what the wrapper builds the kinetic-node image from
#   install.sh              the installer, which kinetic update runs from the release it updates to
#   kinetic-hub-linux-*     the hub, compiled
#   kinetic-board.tar.gz    the board built, for a hub run from the binary (KINETIC_HUB_BOARD=DIRECTORY)
#   kinetic-hub-docker.tar.gz  what install.sh --hub and the hub's updater install: the compose file,
#                           the Caddyfile, the host command kinetic-hub and its systemd units
#   SHA256SUMS
packaging_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root="$packaging_dir/.."
hub_entry="$root/src/hub/kinetic-hub.ts"
output_dir="$packaging_dir/dist"

for file in "$hub_entry" "$root/src/node/kinetic.ts" "$packaging_dir/node/kinetic" "$packaging_dir/node/Dockerfile" "$root/package.json" "$root/install.sh"; do
    if [ ! -f "$file" ]; then
        printf 'Cannot build: expected %s.\n' "${file#"$root/"}" >&2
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

version=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)".*/\1/p' "$root/package.json" | head -n 1)
[ -n "$version" ] || { printf '%s\n' 'Cannot build: package.json has no version like 1.2.3.' >&2; exit 1; }

build_dir=$(mktemp -d "$packaging_dir/build.XXXXXX")
trap 'rm -rf "$build_dir"' 0
trap 'exit 1' HUP INT TERM

cd "$root"
# The wrapper knows its version, so it builds and names the image of exactly this release.
sed "s/^version='@VERSION@'\$/version='$version'/" "$packaging_dir/node/kinetic" > "$build_dir/kinetic"
grep -q "^version='$version'\$" "$build_dir/kinetic" || { printf '%s\n' 'Cannot build: the wrapper has no version line.' >&2; exit 1; }
chmod 755 "$build_dir/kinetic"
# The image's build context: the Dockerfile at its root, then the node's sources without tests.
context="$build_dir/context"
# packaging/rayforce-libs is empty here: an image built from this context builds Rayforce from source.
mkdir -p "$context/src" "$context/scripts" "$context/packaging/rayforce-libs"
cp "$packaging_dir/node/Dockerfile" package.json tsconfig.json rayforce.json "$context/"
cp scripts/rayforce.sh scripts/rayforce-image.sh "$context/scripts/"
cp -R src/node src/shared "$context/src/"
find "$context/src" \( -name '*.test.ts' -o -name '*.cases.ts' \) -exec rm -f {} +
(cd "$context" && tar -cf - Dockerfile package.json tsconfig.json rayforce.json scripts packaging src | gzip -n -9) > "$build_dir/kinetic-node.tar.gz"
rm -rf "$context"
cp install.sh "$build_dir/install.sh"
(cd "$build_dir" && checksum kinetic kinetic-node.tar.gz install.sh) >> "$build_dir/SHA256SUMS"

# The hub's Docker install: the same files for every release, the image tag lives in .env.
hub_bundle="$build_dir/hub-bundle"
mkdir -p "$hub_bundle/systemd"
cp "$packaging_dir/hub/docker-compose.yml" "$packaging_dir/hub/Caddyfile" "$packaging_dir/hub/kinetic-hub" "$hub_bundle/"
cp "$packaging_dir"/hub/systemd/kinetic-hub-update.* "$hub_bundle/systemd/"
(cd "$hub_bundle" && tar -cf - docker-compose.yml Caddyfile kinetic-hub systemd | gzip -n -9) > "$build_dir/kinetic-hub-docker.tar.gz"
rm -rf "$hub_bundle"
(cd "$build_dir" && checksum kinetic-hub-docker.tar.gz) >> "$build_dir/SHA256SUMS"

# The board, as its image has it (board/Dockerfile).
(cd "$root/board" && bun install --frozen-lockfile --ignore-scripts >/dev/null && bun run build >/dev/null)
(cd "$root/board/dist" && tar -cf - . | gzip -n -9) > "$build_dir/kinetic-board.tar.gz"
(cd "$build_dir" && checksum kinetic-board.tar.gz) >> "$build_dir/SHA256SUMS"

# The hub runs on Linux servers.
for target in linux-x64-baseline linux-arm64; do
    asset="kinetic-hub-${target%-baseline}"
    bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target="bun-$target" --outfile="$build_dir/$asset" "$hub_entry"
    (cd "$build_dir" && checksum "$asset") >> "$build_dir/SHA256SUMS"
done

# The hub's database engine for a hub run from the binary (HUB.md, Quick start (systemd)): Rayforce's
# library for each platform, built beforehand into KINETIC_RAYFORCE_LIBS (release.yml builds it with
# the image's rayforce stage). Without it the release has no library files.
if [ -n "${KINETIC_RAYFORCE_LIBS:-}" ]; then
    for arch in x64 arm64; do
        cp "$KINETIC_RAYFORCE_LIBS/librayforce-linux-$arch.so" "$build_dir/"
        (cd "$build_dir" && checksum "librayforce-linux-$arch.so") >> "$build_dir/SHA256SUMS"
    done
fi

mkdir -p "$output_dir"
rm -f "$output_dir/SHA256SUMS"
mv "$build_dir"/kinetic "$build_dir"/kinetic-* "$build_dir"/install.sh "$output_dir/"
for lib in "$build_dir"/librayforce-*.so; do [ -f "$lib" ] && mv "$lib" "$output_dir/"; done
mv "$build_dir/SHA256SUMS" "$output_dir/"
printf 'Release files for %s are in %s\n' "$version" "$output_dir"
