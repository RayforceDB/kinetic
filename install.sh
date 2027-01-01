#!/bin/sh
set -eu

# Installs the kinetic command: a small wrapper that runs the Kinetic node in a container, and the
# sources the wrapper builds the container image from. Both are verified against the release's
# SHA256SUMS before anything is put in place.
fail() {
    printf 'kinetic: %s\n' "$*" >&2
    exit 1
}
# install.sh --hub [--domain=NAME] [--proxy[=PORT]] [--dir=DIR]: installs a Kinetic hub on a Linux
# server with Docker Compose, Caddy for TLS (or your own proxy) and the host command kinetic-hub,
# which updates it from GitHub releases (HUB.md, "Install"). Run as root. Run it again to repair or
# re-pin an install; an existing config/hub.env is kept.
if [ "${1:-}" = --hub ]; then
    shift
    hub_dir=/opt/kinetic-hub domain= proxy= port=
    for arg in "$@"; do
        case "$arg" in
            --domain=*) domain=${arg#--domain=} ;;
            --proxy) proxy=yes ;;
            --proxy=*) proxy=yes port=${arg#--proxy=} ;;
            --dir=*) hub_dir=${arg#--dir=} ;;
            *) fail "usage: install.sh --hub [--domain=hub.example.org] [--proxy[=PORT]] [--dir=/opt/kinetic-hub]" ;;
        esac
    done
    case "$hub_dir" in /*) ;; *) fail '--dir must be an absolute path' ;; esac
    [ "$(uname -s)" = Linux ] || fail 'A hub runs on Linux.'
    [ "$(id -u)" = 0 ] || fail 'Installing a hub needs root: curl -fsSL https://kinetic.rayforcedb.com/install.sh | sudo sh -s -- --hub'
    command -v systemctl >/dev/null 2>&1 || fail 'A hub install needs systemd for its updater.'
    for tool in curl sha256sum tar gzip flock; do
        command -v "$tool" >/dev/null 2>&1 || fail "Install $tool first."
    done
    # Questions come from the terminal even when this script arrives on a pipe.
    if [ -r /dev/tty ] && (: < /dev/tty) 2>/dev/null; then tty=/dev/tty; else tty=; fi
    ask() { # ask VARIABLE QUESTION [DEFAULT]
        [ -n "$tty" ] || fail "$2: give it as a flag, there is no terminal to ask on"
        if [ -n "${3:-}" ]; then printf '%s [%s]: ' "$2" "$3" > "$tty"; else printf '%s: ' "$2" > "$tty"; fi
        IFS= read -r answer < "$tty" || answer=
        [ -n "$answer" ] || answer=${3:-}
        eval "$1=\$answer"
    }

    version=${KINETIC_VERSION:-latest}
    if [ "$version" = latest ]; then
        url=$(curl -q -fsS -o /dev/null -w '%{redirect_url}' --proto '=https' https://github.com/RayforceDB/kinetic/releases/latest) ||
            fail 'Could not reach GitHub to find the latest release.'
        version=${url##*/tag/v}
    fi
    printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || fail "KINETIC_VERSION must look like 1.2.3 (got $version)."

    if ! command -v docker >/dev/null 2>&1; then
        ask reply 'Docker is not installed. Install it now with Docker'"'"'s script from get.docker.com? (y/n)' y
        case "$reply" in [yY]*) curl -fsSL https://get.docker.com | sh || fail 'Installing Docker failed.' ;;
            *) fail 'Install Docker (https://docs.docker.com/engine/install/) and run this again.' ;; esac
    fi
    docker compose version >/dev/null 2>&1 || fail 'Docker Compose v2 is missing (the docker-compose-plugin package).'
    systemctl enable --now docker >/dev/null 2>&1 || true

    stage=$(mktemp -d)
    trap 'rm -rf "$stage"' 0
    trap 'exit 1' HUP INT TERM
    base="https://github.com/RayforceDB/kinetic/releases/download/v$version"
    for asset in SHA256SUMS kinetic-hub-docker.tar.gz; do
        curl -q -fsSL --proto '=https' --proto-redir '=https' -o "$stage/$asset" "$base/$asset" ||
            fail "Could not download $asset of release $version (releases before 1.1.0 have no Docker install)."
    done
    want=$(awk '$2 == "kinetic-hub-docker.tar.gz" || $2 == "*kinetic-hub-docker.tar.gz" { print tolower($1) }' "$stage/SHA256SUMS")
    [ ${#want} = 64 ] && [ "$(sha256sum < "$stage/kinetic-hub-docker.tar.gz" | cut -d' ' -f1)" = "$want" ] ||
        fail 'SHA-256 mismatch for kinetic-hub-docker.tar.gz.'
    mkdir "$stage/bundle"
    gzip -dc "$stage/kinetic-hub-docker.tar.gz" | tar -xf - -C "$stage/bundle"
    if [ -e /usr/local/bin/kinetic-hub ] && ! grep -q 'install.sh --hub set up with Docker Compose' /usr/local/bin/kinetic-hub 2>/dev/null; then
        fail '/usr/local/bin/kinetic-hub is another program (a hub binary under systemd?). Stop that hub and move it away first.'
    fi

    printf 'Installing Kinetic hub %s in %s\n' "$version" "$hub_dir"
    install -d -m 755 "$hub_dir"
    # The hub runs as uid 65532 in its image; its config, key and database belong to it.
    install -d -o 65532 -g 65532 -m 700 "$hub_dir/config" "$hub_dir/data" "$hub_dir/data/backups" "$hub_dir/data/update"
    env_file="$hub_dir/.env"
    get() { [ -f "$env_file" ] && sed -n "s/^$1=//p" "$env_file" | tail -n 1 || true; }
    [ -n "$domain" ] || domain=$(get KINETIC_HUB_DOMAIN)
    [ -n "$domain" ] || ask domain 'The hub'"'"'s domain name (its DNS A/AAAA record must point at this server), for example hub.example.org'
    domain=${domain#https://}; domain=${domain%%/*}
    printf '%s' "$domain" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$' || fail "Not a domain name: $domain"
    profiles=$(get COMPOSE_PROFILES)
    [ -n "$port" ] || port=$(get KINETIC_HUB_PORT)
    if [ -n "$proxy" ]; then profiles=
    elif [ ! -f "$env_file" ]; then
        if command -v ss >/dev/null 2>&1 && ss -Htln '( sport = :443 or sport = :80 )' | grep -q .; then
            printf '%s\n' 'Ports 80 or 443 are in use here, so the hub goes behind your own proxy (nginx, Caddy, ...).'
            profiles=
        else profiles=caddy; fi
    fi
    if [ -z "$profiles" ] && [ -z "$port" ]; then ask port 'Port on 127.0.0.1 for your proxy to forward to' 8080; fi
    [ -n "$port" ] || port=8080
    printf '%s' "$port" | grep -Eq '^[0-9]+$' || fail "Not a port: $port"
    auto=$(get KINETIC_HUB_AUTO_UPDATE)
    board=$(get KINETIC_BOARD_VERSION)
    {
        printf '# Kinetic hub, written by install.sh --hub. kinetic-hub update changes KINETIC_HUB_VERSION.\n'
        printf 'KINETIC_HUB_DOMAIN=%s\nKINETIC_HUB_VERSION=%s\nKINETIC_HUB_PORT=%s\nCOMPOSE_PROFILES=%s\nKINETIC_HUB_AUTO_UPDATE=%s\n' \
            "$domain" "$version" "$port" "$profiles" "${auto:-true}"
        [ -z "$board" ] || printf 'KINETIC_BOARD_VERSION=%s\n' "$board"
    } > "$env_file.new"
    chmod 644 "$env_file.new"  # no secrets: kinetic-hub status reads it without sudo
    mv -f "$env_file.new" "$env_file"
    cp "$stage/bundle/docker-compose.yml" "$stage/bundle/Caddyfile" "$hub_dir/"
    for unit in kinetic-hub-update.service kinetic-hub-update.timer kinetic-hub-update.path; do
        sed "s#@DIR@#$hub_dir#g" "$stage/bundle/systemd/$unit" > "/etc/systemd/system/$unit"
    done
    sed "s#@DIR@#$hub_dir#g" "$stage/bundle/kinetic-hub" > /usr/local/bin/.kinetic-hub.new
    chmod 755 /usr/local/bin/.kinetic-hub.new
    mv -f /usr/local/bin/.kinetic-hub.new /usr/local/bin/kinetic-hub
    compose() { (cd "$hub_dir" && docker compose "$@"); }
    compose pull --quiet || fail "Could not pull the images for $version."

    if [ ! -f "$hub_dir/config/hub.env" ]; then
        printf '\n%s\n' 'Now the GitHub App (HUB.md, "Register the GitHub App"): its private key, App ID, Client ID and client secret.'
        key=
        while :; do
            ask key 'Path to the GitHub App private key (.pem)'
            [ -f "$key" ] && grep -q 'BEGIN .*PRIVATE KEY' "$key" && break
            printf '%s\n' "Not a private key file: $key" > "${tty:-/dev/stderr}"
            [ -n "$tty" ] || exit 1
        done
        install -o 65532 -g 65532 -m 600 "$key" "$hub_dir/config/github-app.pem"
        [ -n "$tty" ] || fail 'Configuring the hub asks questions: run the installer from a terminal.'
        compose run --rm hub init --origin="https://$domain" --github-app-key=/etc/kinetic-hub/github-app.pem < "$tty" ||
            fail 'kinetic-hub init failed; fix the answer and run the installer again.'
    else
        printf '%s\n' "Keeping the configuration in $hub_dir/config/hub.env."
    fi
    compose run --rm -T hub check || printf '%s\n' 'Some checks failed (above). The hub starts anyway; fix them and run: kinetic-hub check'
    compose up -d --remove-orphans || fail 'Could not start the hub.'
    systemctl daemon-reload
    systemctl enable --now kinetic-hub-update.timer kinetic-hub-update.path >/dev/null 2>&1 ||
        printf '%s\n' 'Could not enable the updater units; automatic updates are off until: systemctl enable --now kinetic-hub-update.timer kinetic-hub-update.path'
    printf '%s' 'Waiting for the hub to become healthy'
    i=0
    while [ $i -lt 36 ]; do
        c=$(compose ps -q hub)
        [ -n "$c" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$c" 2>/dev/null)" = healthy ] && break
        printf .; sleep 5; i=$((i + 1))
    done
    printf '\n'
    [ $i -lt 36 ] || fail 'The hub did not become healthy. See: kinetic-hub logs'
    printf '\nKinetic hub %s is running: https://%s\n' "$version" "$domain"
    if [ -z "$profiles" ]; then
        printf 'Point your proxy for %s at http://127.0.0.1:%s (WebSockets on /bus included), for example with nginx:\n' "$domain" "$port"
        printf '  location / { proxy_pass http://127.0.0.1:%s; proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade;\n' "$port"
        printf '               proxy_set_header Connection upgrade; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; }\n'
    else
        printf 'Caddy gets its TLS certificate on first visit; ports 80 and 443 must be reachable.\n'
    fi
    printf '%s\n' "Its files are in $hub_dir. Manage it with kinetic-hub: status, logs, update, token create NAME, role list, ..." \
        'It updates itself to each new release within its major version (kinetic-hub update off turns that off).'
    exit 0
fi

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
