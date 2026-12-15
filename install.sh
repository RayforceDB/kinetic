#!/bin/sh
set -eu

# Installs the kinetic command: a small wrapper that runs the Kinetic node in a container, and the
# sources the wrapper builds the container image from. Both are verified against the release's
# SHA256SUMS before anything is put in place.
fail() {
    printf 'kinetic: %s\n' "$*" >&2
    exit 1
}

case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail 'Supported operating systems are Linux and macOS.' ;;
esac

# KINETIC_VERSION=1.2.3 installs that release; the default is the latest.
version=${KINETIC_VERSION:-latest}
case "$version" in
    latest) release_url=https://github.com/RayforceDB/kinetic/releases/latest/download ;;
    [0-9]*.[0-9]*.[0-9]*)
        case "$version" in *[!0-9.]*) fail "KINETIC_VERSION must look like 1.2.3." ;; esac
        release_url="https://github.com/RayforceDB/kinetic/releases/download/v$version" ;;
    *) fail "KINETIC_VERSION must look like 1.2.3." ;;
esac
home=${HOME:?Set HOME to your user home directory}
bin_dir="$home/.local/bin"
destination="$bin_dir/kinetic"
share="${XDG_DATA_HOME:-$home/.local/share}/kinetic"

if command -v sha256sum >/dev/null 2>&1; then
    checksum() { sha256sum; }
elif command -v shasum >/dev/null 2>&1; then
    checksum() { shasum -a 256; }
else
    fail 'Install sha256sum or shasum to verify the download.'
fi
command -v tar >/dev/null 2>&1 && command -v gzip >/dev/null 2>&1 || fail 'Install tar and gzip to unpack the download.'

mkdir -p "$bin_dir" "$share"
[ ! -d "$destination" ] || fail "Installation path is a directory: $destination"
work_dir=$(mktemp -d "$bin_dir/.kinetic-install.XXXXXX")
trap 'rm -rf "$work_dir"' 0
trap 'exit 1' HUP INT TERM

download() {
    curl -q --fail --silent --show-error --location \
        --proto '=https' --proto-redir '=https' \
        --output "$work_dir/$1" "$release_url/$1" ||
        fail "Could not download $1 from the GitHub release."
}
# The one SHA-256 the manifest gives for a file name, or nothing.
expected() {
    LC_ALL=C awk -v asset="$1" '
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
    ' "$work_dir/SHA256SUMS"
}
verify() {
    want=$(expected "$1") || fail "Expected one valid SHA-256 entry for $1."
    download "$1"
    actual=$(checksum < "$work_dir/$1") || fail "Could not hash $1."
    [ "${actual%% *}" = "$want" ] || fail "SHA-256 mismatch for $1."
}

download SHA256SUMS
verify kinetic
verify kinetic-node.tar.gz
installed=$(sed -n "s/^version='\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)'\$/\1/p" "$work_dir/kinetic" | head -n 1)
[ -n "$installed" ] || fail 'The downloaded kinetic has no version.'

# The image sources go where the wrapper looks for them; the wrapper builds the image on first use.
mkdir "$work_dir/node"
(cd "$work_dir/node" && gzip -dc "$work_dir/kinetic-node.tar.gz" | tar -xf -) || fail 'Could not unpack kinetic-node.tar.gz.'
[ -f "$work_dir/node/Dockerfile" ] || fail 'kinetic-node.tar.gz holds no Dockerfile.'
rm -rf "$share/node-$installed"
mv "$work_dir/node" "$share/node-$installed"

chmod 755 "$work_dir/kinetic"
mv -f "$work_dir/kinetic" "$destination"
printf 'Installed kinetic %s to %s\n' "$installed" "$destination"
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
if ! command -v docker >/dev/null 2>&1 && ! command -v podman >/dev/null 2>&1; then
    printf '\n%s\n' 'Kinetic runs in a container: install Docker (https://docs.docker.com/get-docker/) or Podman first.'
fi
printf '\n%s\n' "Next, run: $run"
printf '%s\n' 'It walks you through setup: Claude sign-in, GitHub sign-in, your agent, projects and limits.'
