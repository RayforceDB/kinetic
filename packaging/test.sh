#!/bin/sh
set -eu

packaging_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
fixture_dir=$(mktemp -d)
trap 'rm -rf "$fixture_dir"' 0
trap 'exit 1' HUP INT TERM

fixture_repo="$fixture_dir/repo with spaces"
build_tools="$fixture_dir/build-tools"
install_tools="$fixture_dir/install-tools"
mkdir -p "$fixture_repo/packaging" "$fixture_repo/src/node" "$fixture_repo/src/hub" "$build_tools" "$install_tools"
cp "$packaging_dir/build.sh" "$fixture_repo/packaging/"
printf '%s\n' 'console.log("fixture");' > "$fixture_repo/src/node/kinetic.ts"
printf '%s\n' 'console.log("fixture");' > "$fixture_repo/src/hub/kinetic-hub.ts"

cat > "$build_tools/bun" <<'STUB'
#!/bin/sh
set -eu
[ "$#" -eq 7 ]
[ "$1" = build ]
[ "$2" = --compile ]
[ "$3" = --no-compile-autoload-dotenv ]
[ "$4" = --no-compile-autoload-bunfig ]
shift 2
case "${5##*/}" in
    kinetic.ts) name=kinetic ;;
    kinetic-hub.ts) name=kinetic-hub ;;
    *) exit 1 ;;
esac
case "$name $3" in
    *' --target=bun-linux-x64-baseline') asset=$name-linux-x64 ;;
    *' --target=bun-linux-arm64') asset=$name-linux-arm64 ;;
    'kinetic --target=bun-darwin-x64') asset=kinetic-darwin-x64 ;;
    'kinetic --target=bun-darwin-arm64') asset=kinetic-darwin-arm64 ;;
    *) exit 1 ;;
esac
case "$4" in
    --outfile=/*/"$asset") outfile=${4#--outfile=} ;;
    *) exit 1 ;;
esac
[ -f "$5" ]
printf '#!/bin/sh\nprintf "%%s\\n" "%s"\n' "$asset" > "$outfile"
chmod 755 "$outfile"
STUB
chmod +x "$build_tools/bun"
PATH="$build_tools:$PATH" sh "$fixture_repo/packaging/build.sh"
release_dir="$fixture_repo/packaging/dist"
[ "$(wc -l < "$release_dir/SHA256SUMS" | tr -d '[:space:]')" = 6 ]
for asset in kinetic-linux-x64 kinetic-linux-arm64 kinetic-darwin-x64 kinetic-darwin-arm64 kinetic-hub-linux-x64 kinetic-hub-linux-arm64; do
    [ "$("$release_dir/$asset")" = "$asset" ]
    grep -q "  $asset\$" "$release_dir/SHA256SUMS"
done

for utility in awk chmod mkdir mktemp mv rm; do
    ln -s "$(command -v "$utility")" "$install_tools/$utility"
done
for utility in sha256sum shasum; do
    if command -v "$utility" >/dev/null 2>&1; then
        ln -s "$(command -v "$utility")" "$install_tools/$utility"
    fi
done

cat > "$install_tools/uname" <<'STUB'
#!/bin/sh
set -eu
case "$1" in
    -s) printf '%s\n' "$FIXTURE_OS" ;;
    -m) printf '%s\n' "$FIXTURE_ARCH" ;;
    *) exit 1 ;;
esac
STUB

cat > "$install_tools/curl" <<'STUB'
#!/bin/sh
set -eu
[ "$#" -eq 12 ]
[ "$1 $2 $3 $4 $5" = '-q --fail --silent --show-error --location' ]
[ "$6 $7 $8 $9" = '--proto =https --proto-redir =https' ]
[ "${10}" = --output ]
case "${12}" in
    https://github.com/RayforceDB/kinetic/releases/latest/download/*|\
    https://github.com/RayforceDB/kinetic/releases/download/v1.2.3/*)
        name=${12##*/}
        case "$name" in
            SHA256SUMS|kinetic-linux-x64|kinetic-linux-arm64|kinetic-darwin-x64|kinetic-darwin-arm64)
                exec "$FIXTURE_CP" "$FIXTURE_RELEASE/$name" "${11}" ;;
        esac ;;
esac
exit 1
STUB
chmod +x "$install_tools/uname" "$install_tools/curl"

shell=$(command -v sh)
export FIXTURE_RELEASE="$release_dir"
export FIXTURE_CP="$(command -v cp)"

run_installer() {
    FIXTURE_OS="$1" FIXTURE_ARCH="$2" HOME="$3" \
        PATH="$install_tools${FIXTURE_EXTRA_PATH:+:$FIXTURE_EXTRA_PATH}" SHELL="${FIXTURE_SHELL:-/bin/sh}" \
        "$shell" "$packaging_dir/../install.sh"
}

for platform in 'Linux x86_64 linux-x64' 'Linux aarch64 linux-arm64' \
    'Darwin x86_64 darwin-x64' 'Darwin arm64 darwin-arm64'; do
    read -r os arch platform_name <<EOF
$platform
EOF
    fixture_home="$fixture_dir/home $platform_name"
    mkdir -p "$fixture_home"
    printf '%s\n' 'profile fixture' > "$fixture_home/.profile"
    output=$(run_installer "$os" "$arch" "$fixture_home")
    printf '%s\n' "$output" | grep -Fx '  export PATH="$HOME/.local/bin:$PATH"' >/dev/null
    printf '%s\n' "$output" | grep -Fx "$fixture_home/.local/bin is not on your PATH yet." >/dev/null
    printf '%s\n' "$output" | grep -Fx "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.profile" >/dev/null
    printf '%s\n' "$output" | grep -Fx "Next, run: $fixture_home/.local/bin/kinetic" >/dev/null
    [ "$("$fixture_home/.local/bin/kinetic")" = "kinetic-$platform_name" ]
    [ "$(cat "$fixture_home/.profile")" = 'profile fixture' ]
    [ ! -e "$fixture_home/.bashrc" ]
    [ ! -e "$fixture_home/.zshrc" ]
done

fixture_home="$fixture_dir/home linux-x64"

# The PATH hint names the startup file of the user's shell; nothing is written to it.
expect_hint() {
    line=$1
    shift
    output=$(run_installer "$@")
    printf '%s\n' "$output" | grep -Fx -- "$line" >/dev/null ||
        { printf 'Expected the line: %s\n%s\n' "$line" "$output" >&2; exit 1; }
    printf '%s\n' "$output" | grep -Fx '  export PATH="$HOME/.local/bin:$PATH"' >/dev/null
}
FIXTURE_SHELL=/bin/zsh expect_hint "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.zshrc" Linux x86_64 "$fixture_home"
FIXTURE_SHELL=/usr/bin/bash expect_hint "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.bashrc" Linux x86_64 "$fixture_home"
FIXTURE_SHELL=/bin/bash expect_hint "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.bash_profile" Darwin arm64 "$fixture_home"
FIXTURE_SHELL=/opt/homebrew/bin/fish expect_hint '  fish_add_path ~/.local/bin' Darwin arm64 "$fixture_home"
[ ! -e "$fixture_home/.bashrc" ] && [ ! -e "$fixture_home/.zshrc" ] && [ ! -e "$fixture_home/.bash_profile" ]

# Already on PATH: no hint, and the next step is plain kinetic.
output=$(FIXTURE_EXTRA_PATH="$fixture_home/.local/bin" run_installer Linux x86_64 "$fixture_home")
printf '%s\n' "$output" | grep -Fx 'Next, run: kinetic' >/dev/null
if printf '%s\n' "$output" | grep -F 'not on your PATH' >/dev/null; then
    printf '%s\n' 'Expected no PATH hint when ~/.local/bin is on PATH.' >&2
    exit 1
fi

if [ -x "$install_tools/shasum" ]; then
    rm -f "$install_tools/sha256sum"
    run_installer Linux amd64 "$fixture_home" > /dev/null
fi

# A pinned version downloads from that tag.
pinned_home="$fixture_dir/home pinned"
mkdir -p "$pinned_home"
KINETIC_VERSION=1.2.3 run_installer Linux x86_64 "$pinned_home" > /dev/null
[ "$("$pinned_home/.local/bin/kinetic")" = kinetic-linux-x64 ]

expect_failure() {
    message=$1
    shift
    if run_installer "$@" > "$fixture_dir/install.log" 2>&1; then
        printf 'Expected installer to fail: %s\n' "$message" >&2
        exit 1
    fi
    grep -F "$message" "$fixture_dir/install.log" >/dev/null
}

for bad in v1.2.3 1.2 1.2.3-rc1 '1.2.3;x' latest/../x; do
    KINETIC_VERSION=$bad expect_failure 'KINETIC_VERSION must look like 1.2.3' Linux x86_64 "$fixture_home"
done
KINETIC_VERSION=9.9.9 expect_failure 'Could not download' Linux x86_64 "$fixture_home"
expect_failure 'Supported operating systems' FreeBSD x86_64 "$fixture_home"
expect_failure 'Supported architectures' Linux riscv64 "$fixture_home"
printf '%s\n' 'tampered binary' >> "$release_dir/kinetic-linux-x64"
expect_failure 'SHA-256 mismatch' Linux x86_64 "$fixture_home"
printf '%s\n' 'invalid kinetic-linux-x64' >> "$release_dir/SHA256SUMS"
expect_failure 'Expected one valid SHA-256 entry' Linux x86_64 "$fixture_home"
[ "$("$fixture_home/.local/bin/kinetic")" = kinetic-linux-x64 ]
[ -z "$(find "$fixture_home/.local/bin" -name '.kinetic-install.*' -print)" ]

printf '%s\n' 'Offline packaging fixtures passed.'
