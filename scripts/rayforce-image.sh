#!/bin/sh
# Rayforce's library for an image being built: the one the release built natively for this platform
# (packaging/rayforce-libs/librayforce-linux-ARCH.so, put there by the release workflow from its rayforce
# job), else built here from the source rayforce.json pins (scripts/rayforce.sh), as a plain docker build
# does. Building it under QEMU for arm64 took most of a release's image time.
#
#   scripts/rayforce-image.sh OUT_DIR PREBUILT_DIR
set -eu
out=$1 prebuilt=$2
case "$(uname -m)" in aarch64|arm64) arch=arm64 march=armv8-a ;; *) arch=x64 march=x86-64-v2 ;; esac
lib="$prebuilt/librayforce-linux-$arch.so"
if [ -f "$lib" ]; then
  mkdir -p "$out" && install -m 644 "$lib" "$out/librayforce.so"
  echo "Rayforce: the release's library for linux-$arch"
  exit 0
fi
if ! command -v make >/dev/null || ! command -v git >/dev/null || ! command -v cc >/dev/null; then
  apt-get update && apt-get install -y --no-install-recommends ca-certificates git make gcc libc6-dev && rm -rf /var/lib/apt/lists/*
fi
sh "$(dirname -- "$0")/rayforce.sh" "$out" "$march"
