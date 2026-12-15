#!/bin/sh
set -eu

fail() {
    printf 'kinetic: %s\n' "$*" >&2
    exit 1
}

case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail 'Supported operating systems are Linux and macOS.' ;;
esac
case "$(uname -m)" in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) fail 'Supported architectures are x64 and arm64.' ;;
esac

asset="kinetic-$os-$arch"
# KINETIC_VERSION=1.2.3 installs that release; the default is the latest.
version=${KINETIC_VERSION:-latest}
case "$version" in
    latest) release_url=https://github.com/RayforceDB/kinetic/releases/latest/download ;;
    [0-9]*.[0-9]*.[0-9]*)
        case "$version" in *[!0-9.]*) fail "KINETIC_VERSION must look like 1.2.3." ;; esac
        release_url="https://github.com/RayforceDB/kinetic/releases/download/v$version" ;;
    *) fail "KINETIC_VERSION must look like 1.2.3." ;;
esac
bin_dir="${HOME:?Set HOME to your user home directory}/.local/bin"
destination="$bin_dir/kinetic"

if command -v sha256sum >/dev/null 2>&1; then
    checksum() { sha256sum; }
elif command -v shasum >/dev/null 2>&1; then
    checksum() { shasum -a 256; }
else
    fail 'Install sha256sum or shasum to verify the download.'
fi

mkdir -p "$bin_dir"
[ ! -d "$destination" ] || fail "Installation path is a directory: $destination"
work_dir=$(mktemp -d "$bin_dir/.kinetic-install.XXXXXX")
trap 'rm -rf "$work_dir"' 0
trap 'exit 1' HUP INT TERM

download() {
    curl -q --fail --silent --show-error --location \
        --proto '=https' --proto-redir '=https' \
        --output "$work_dir/$1" "$release_url/$1" ||
        fail "Could not download $1 from the latest GitHub release."
}

download SHA256SUMS
expected=$(LC_ALL=C awk -v asset="$asset" '
    $2 == asset || $2 == "*" asset {
        count++
        if (NF == 2 && length($1) == 64 && $1 ~ /^[[:xdigit:]]+$/) {
            digest = tolower($1)
        }
    }
    END {
        if (count != 1 || digest == "") exit 1
        print digest
    }
' "$work_dir/SHA256SUMS") || fail "Expected one valid SHA-256 entry for $asset."

download "$asset"
actual=$(checksum < "$work_dir/$asset") || fail "Could not hash $asset."
[ "${actual%% *}" = "$expected" ] || fail "SHA-256 mismatch for $asset."

chmod 755 "$work_dir/$asset"
mv -f "$work_dir/$asset" "$destination"
printf 'Installed kinetic to %s\n' "$destination"
case ":${PATH-}:" in
    *":$bin_dir:"*) run=kinetic ;;
    *)
        run=$destination
        # Name the startup file of the user's login shell, so the fix survives new terminals.
        case "${SHELL-}" in
            */zsh) rc='~/.zshrc' ;;
            */bash) if [ "$os" = darwin ]; then rc='~/.bash_profile'; else rc='~/.bashrc'; fi ;;
            */fish) rc= ;;
            *) rc='~/.profile' ;;
        esac
        printf '\n%s\n' "$bin_dir is not on your PATH yet."
        if [ -n "$rc" ]; then
            printf '%s\n' "To add it for new terminals, run:" \
                "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> $rc"
        else
            printf '%s\n' 'To add it for new terminals, run:' '  fish_add_path ~/.local/bin'
        fi
        printf '%s\n' 'To use kinetic by name in this shell, run:' \
            '  export PATH="$HOME/.local/bin:$PATH"'
        ;;
esac
printf '\n%s\n' "Next, run: $run"
printf '%s\n' 'It walks you through setup: Claude Code, GitHub sign-in, opting in and limits.'
