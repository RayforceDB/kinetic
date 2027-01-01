#!/bin/sh
# Offline fixtures for build.sh, install.sh and the kinetic wrapper. Nothing is downloaded and no
# container is started: curl, uname, bun and docker are stand-ins that check how they are called.
set -eu
# Never reach a real node on this machine: outside wrap (whose engine is a stand-in) the
# fixtures name a container no one runs.
export KINETIC_CONTAINER=kinetic-fixture-node

packaging_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root="$packaging_dir/.."
fixture_dir=$(mktemp -d)
trap 'rm -rf "$fixture_dir"' 0
trap 'exit 1' HUP INT TERM
version=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([0-9.]*\)".*/\1/p' "$root/package.json" | head -n 1)
# The release takes its notes from CHANGELOG.md's section for this version: without one it publishes
# nothing (1.7.1 and 1.7.2 were tagged and never released for want of it).
grep -qx "## $version" "$root/CHANGELOG.md" || { printf 'CHANGELOG.md has no section "## %s" for package.json'"'"'s version\n' "$version" >&2; exit 1; }

check() { "$@" || { printf 'Check failed: %s\n' "$*" >&2; exit 1; }; }
has() { grep -Fx -- "$1" "$2" >/dev/null || { printf 'Expected the line: %s\nin %s:\n' "$1" "$2" >&2; cat "$2" >&2; exit 1; }; }
contains() { grep -F -- "$1" "$2" >/dev/null || { printf 'Expected: %s\nin %s:\n' "$1" "$2" >&2; cat "$2" >&2; exit 1; }; }
lacks() { if grep -F -- "$1" "$2" >/dev/null; then printf 'Did not expect: %s\nin %s\n' "$1" "$2" >&2; exit 1; fi; }

# ---------- build.sh ----------
fixture_repo="$fixture_dir/repo with spaces"
build_tools="$fixture_dir/build-tools"
mkdir -p "$fixture_repo/packaging/node" "$fixture_repo/src/node" "$fixture_repo/src/shared" "$fixture_repo/src/hub" "$fixture_repo/board" "$build_tools"
cp "$packaging_dir/build.sh" "$fixture_repo/packaging/"
cp "$packaging_dir/node/kinetic" "$packaging_dir/node/Dockerfile" "$fixture_repo/packaging/node/"
mkdir -p "$fixture_repo/packaging/hub"
cp -R "$packaging_dir/hub/docker-compose.yml" "$packaging_dir/hub/Caddyfile" "$packaging_dir/hub/kinetic-hub" "$packaging_dir/hub/systemd" "$fixture_repo/packaging/hub/"
cp "$root/package.json" "$root/tsconfig.json" "$root/install.sh" "$root/rayforce.json" "$fixture_repo/"
mkdir -p "$fixture_repo/scripts" "$fixture_repo/packaging/rayforce-libs" && cp "$root/scripts/rayforce.sh" "$root/scripts/rayforce-image.sh" "$fixture_repo/scripts/"
printf '%s\n' 'console.log("fixture");' > "$fixture_repo/src/node/kinetic.ts"
printf '%s\n' 'test fixture' > "$fixture_repo/src/node/kinetic.test.ts"
printf '%s\n' 'export {};' > "$fixture_repo/src/shared/bus.ts"
printf '%s\n' 'console.log("fixture");' > "$fixture_repo/src/hub/kinetic-hub.ts"

cat > "$build_tools/bun" <<'STUB'
#!/bin/sh
set -eu
# The board, built in its directory.
case "$PWD $*" in
    */board' install --frozen-lockfile --ignore-scripts') exit 0 ;;
    */board' run build') mkdir -p dist/assets; echo page > dist/index.html; echo script > dist/assets/index-a.js; exit 0 ;;
esac
[ "$#" -eq 7 ]
[ "$1 $2 $3 $4" = 'build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig' ]
[ "${7##*/}" = kinetic-hub.ts ]
case "$5" in
    --target=bun-linux-x64-baseline) asset=kinetic-hub-linux-x64 ;;
    --target=bun-linux-arm64) asset=kinetic-hub-linux-arm64 ;;
    *) exit 1 ;;
esac
case "$6" in --outfile=/*/"$asset") outfile=${6#--outfile=} ;; *) exit 1 ;; esac
printf '#!/bin/sh\nprintf "%%s\\n" "%s"\n' "$asset" > "$outfile"
chmod 755 "$outfile"
STUB
chmod +x "$build_tools/bun"
PATH="$build_tools:$PATH" env -u KINETIC_RAYFORCE_LIBS sh "$fixture_repo/packaging/build.sh" > /dev/null
release_dir="$fixture_repo/packaging/dist"
check [ "$(wc -l < "$release_dir/SHA256SUMS" | tr -d '[:space:]')" = 7 ]
for asset in kinetic kinetic-node.tar.gz install.sh kinetic-hub-docker.tar.gz kinetic-board.tar.gz kinetic-hub-linux-x64 kinetic-hub-linux-arm64; do
    grep -q "  $asset\$" "$release_dir/SHA256SUMS"
done
gzip -dc "$release_dir/kinetic-board.tar.gz" | tar -tf - > "$fixture_dir/board.txt"
has ./index.html "$fixture_dir/board.txt"
has ./assets/index-a.js "$fixture_dir/board.txt"
check [ "$("$release_dir/kinetic-hub-linux-x64")" = kinetic-hub-linux-x64 ]
check [ "$(sh "$release_dir/kinetic" version)" = "$version" ]
gzip -dc "$release_dir/kinetic-node.tar.gz" | tar -tf - > "$fixture_dir/context.txt"
has Dockerfile "$fixture_dir/context.txt"
has package.json "$fixture_dir/context.txt"
has src/node/kinetic.ts "$fixture_dir/context.txt"
has src/shared/bus.ts "$fixture_dir/context.txt"
lacks kinetic.test.ts "$fixture_dir/context.txt"
lacks src/hub "$fixture_dir/context.txt"
gzip -dc "$release_dir/kinetic-hub-docker.tar.gz" | tar -tf - > "$fixture_dir/hub-bundle.txt"
for f in docker-compose.yml Caddyfile kinetic-hub systemd/kinetic-hub-update.service systemd/kinetic-hub-update.timer systemd/kinetic-hub-update.path; do
    has "$f" "$fixture_dir/hub-bundle.txt"
done

# ---------- install.sh ----------
install_tools="$fixture_dir/install-tools"
mkdir -p "$install_tools"
for utility in awk cat chmod gzip head mkdir mktemp mv rm sed tar; do
    ln -s "$(command -v "$utility")" "$install_tools/$utility"
done
for utility in sha256sum shasum; do
    if command -v "$utility" >/dev/null 2>&1; then ln -s "$(command -v "$utility")" "$install_tools/$utility"; fi
done
cat > "$install_tools/uname" <<'STUB'
#!/bin/sh
case "$1" in -s) printf '%s\n' "$FIXTURE_OS" ;; -m) printf 'x86_64\n' ;; *) exit 1 ;; esac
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
            SHA256SUMS|kinetic|kinetic-node.tar.gz|install.sh) exec "$FIXTURE_CP" "$FIXTURE_RELEASE/$name" "${11}" ;;
        esac ;;
esac
exit 1
STUB
chmod +x "$install_tools/uname" "$install_tools/curl"
shell=$(command -v sh)
export FIXTURE_RELEASE="$release_dir" FIXTURE_CP="$(command -v cp)"
# Kept as built, for kinetic update below: the installer's checks tamper with release_dir.
cp -R "$release_dir" "$fixture_dir/release-clean"
run_installer() {
    FIXTURE_OS="$1" HOME="$2" PATH="$install_tools${FIXTURE_EXTRA_PATH:+:$FIXTURE_EXTRA_PATH}" SHELL="${FIXTURE_SHELL:-/bin/sh}" \
        "$shell" "$packaging_dir/../install.sh"
}

for os in Linux Darwin; do
    fixture_home="$fixture_dir/home $os"
    mkdir -p "$fixture_home"
    printf '%s\n' 'profile fixture' > "$fixture_home/.profile"
    run_installer "$os" "$fixture_home" > "$fixture_dir/out.txt"
    has "Installed kinetic $version to $fixture_home/.local/bin/kinetic" "$fixture_dir/out.txt"
    has '  export PATH="$HOME/.local/bin:$PATH"' "$fixture_dir/out.txt"
    has "$fixture_home/.local/bin is not on your PATH yet." "$fixture_dir/out.txt"
    has "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.profile" "$fixture_dir/out.txt"
    has "Next, run: $fixture_home/.local/bin/kinetic" "$fixture_dir/out.txt"
    # No docker or podman on this PATH: the installer says what else is needed.
    contains 'install Docker' "$fixture_dir/out.txt"
    check [ "$(sh "$fixture_home/.local/bin/kinetic" version)" = "$version" ]
    check [ -f "$fixture_home/.local/share/kinetic/node-$version/Dockerfile" ]
    check [ -f "$fixture_home/.local/share/kinetic/node-$version/src/node/kinetic.ts" ]
    check [ "$(cat "$fixture_home/.profile")" = 'profile fixture' ]
    check [ ! -e "$fixture_home/.bashrc" ]
done
fixture_home="$fixture_dir/home Linux"

expect_hint() {
    line=$1; shift
    run_installer "$@" > "$fixture_dir/out.txt"
    has "$line" "$fixture_dir/out.txt"
}
FIXTURE_SHELL=/bin/zsh expect_hint "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.zshrc" Linux "$fixture_home"
FIXTURE_SHELL=/usr/bin/bash expect_hint "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.bashrc" Linux "$fixture_home"
FIXTURE_SHELL=/bin/bash expect_hint "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.bash_profile" Darwin "$fixture_home"
FIXTURE_SHELL=/opt/homebrew/bin/fish expect_hint '  fish_add_path ~/.local/bin' Darwin "$fixture_home"
check [ ! -e "$fixture_home/.bashrc" ]
check [ ! -e "$fixture_home/.zshrc" ]

# Already on PATH, with Docker installed: no hints, and the next step is plain kinetic.
docker_only="$fixture_dir/docker-only"
mkdir -p "$docker_only"
printf '#!/bin/sh\nexit 0\n' > "$docker_only/docker"
chmod +x "$docker_only/docker"
FIXTURE_EXTRA_PATH="$fixture_home/.local/bin:$docker_only" run_installer Linux "$fixture_home" > "$fixture_dir/out.txt"
has 'Next, run: kinetic' "$fixture_dir/out.txt"
lacks 'not on your PATH' "$fixture_dir/out.txt"
lacks 'install Docker' "$fixture_dir/out.txt"

if [ -x "$install_tools/shasum" ]; then
    rm -f "$install_tools/sha256sum"
    run_installer Linux "$fixture_home" > /dev/null
fi

pinned_home="$fixture_dir/home pinned"
mkdir -p "$pinned_home"
KINETIC_VERSION=1.2.3 run_installer Linux "$pinned_home" > /dev/null
check [ -x "$pinned_home/.local/bin/kinetic" ]

expect_failure() {
    message=$1; shift
    if run_installer "$@" > "$fixture_dir/install.log" 2>&1; then
        printf 'Expected installer to fail: %s\n' "$message" >&2; exit 1
    fi
    contains "$message" "$fixture_dir/install.log"
}
for bad in v1.2.3 1.2 1.2.3-rc1 '1.2.3;x' latest/../x; do
    KINETIC_VERSION=$bad expect_failure 'KINETIC_VERSION must look like 1.2.3' Linux "$fixture_home"
done
KINETIC_VERSION=9.9.9 expect_failure 'Could not download' Linux "$fixture_home"
expect_failure 'Supported operating systems' FreeBSD "$fixture_home"
cp "$release_dir/kinetic" "$fixture_dir/kinetic.good"
printf '%s\n' '# tampered' >> "$release_dir/kinetic"
expect_failure 'SHA-256 mismatch for kinetic' Linux "$fixture_home"
cp "$fixture_dir/kinetic.good" "$release_dir/kinetic"
printf 'x' >> "$release_dir/kinetic-node.tar.gz"
expect_failure 'SHA-256 mismatch for kinetic-node.tar.gz' Linux "$fixture_home"
printf '%s\n' 'invalid kinetic' >> "$release_dir/SHA256SUMS"
expect_failure 'Expected one valid SHA-256 entry for kinetic' Linux "$fixture_home"
# A failed install leaves the installed one in place, and no temporary files.
check [ "$(sh "$fixture_home/.local/bin/kinetic" version)" = "$version" ]
check [ -z "$(find "$fixture_home/.local/bin" -name '.kinetic-install.*' -print)" ]

# ---------- the kinetic wrapper ----------
# A docker stand-in that records every call and keeps the container's state and the images it
# has in files. FIXTURE_PULL=fail makes pulls fail; an id stand-in reports FIXTURE_UID/FIXTURE_GID.
engine_dir="$fixture_dir/engine"
mkdir -p "$engine_dir/bin" "$engine_dir/images"
cat > "$engine_dir/bin/docker" <<'STUB'
#!/bin/sh
d=$FIXTURE_ENGINE
printf '%s\n' "${0##*/} $*" >> "$d/calls"
have() { touch "$d/images/$(printf '%s' "$1" | tr '/:' '__')"; }
case "$1" in
    info) [ -z "${FIXTURE_DOWN:-}" ] || [ -f "$d/opened" ] || exit 1; exit 0 ;;
    container)
        [ -f "$d/state" ] || exit 1
        case "$*" in *".Id"*) cat "$d/id" ;; *Config.Image*) cat "$d/image" ;; *RestartCount*) cat "$d/restarts" 2>/dev/null || echo 0 ;; *) cat "$d/state" ;; esac ;;
    exec)
        # The node's await-update: --now answers at once; the updater's first wait too, and the
        # next one finds the container gone (kinetic down meanwhile).
        case "$*" in
            *" kinetic dashboard") exec python3 "$FIXTURE_PTY" dashboard ;;
            *" kinetic status --json"*)
                if [ -f "$d/stall" ]; then exec /bin/sleep 120; fi
                if [ -f "$d/unready" ]; then echo '{"node":{"running":false}}'; exit 0; fi
                printf '%s\n' '{"paired":true,"node":{"running":true}}'
                case " $* " in *" --check "*) exit "${FIXTURE_CHECK:-0}" ;; esac; exit 0 ;;
            *" kinetic await-update --now") exit 0 ;;
            *" kinetic await-update")
                n=$(($(cat "$d/awaits" 2>/dev/null || echo 0) + 1)); printf '%s\n' "$n" > "$d/awaits"
                [ "$n" -eq 1 ] && exit 0
                if [ -n "${FIXTURE_PTY:-}" ]; then
                    while [ -f "$d/state" ]; do sleep 0.1; done
                fi
                rm -f "$d/state"; exit 3 ;;
        esac ;;
    image) [ -f "$d/images/$(printf '%s' "$3" | tr '/:' '__')" ] || exit 1 ;;
    pull)
        [ "${FIXTURE_PULL:-}" != fail ] || { printf '%s\n' 'Error response from daemon: denied' >&2; exit 1; }
        have "$2" ;;
    tag) have "$3" ;;
    build)
        shift
        while [ "$#" -gt 0 ]; do
            case "$1" in
                --tag) have "$2"; shift ;;
                --file) [ "$2" != - ] || cat > "$d/stdin.Dockerfile"; shift ;;
            esac
            shift
        done ;;
    run)
        case " $* " in
            *" first-run ") exit 3 ;;
            *" status --json "*)
                printf '%s\n' '{"paired":true,"node":{"running":false}}'
                case " $* " in *" --check "*) exit "${FIXTURE_CHECK:-0}" ;; esac; exit 0 ;;
            *" status --check "*) exit "${FIXTURE_CHECK:-0}" ;;
            *" --detach "*)
                echo replacement > "$d/id"
                cat "$d/id"
                printf 'running\n' > "$d/state"
                # The image: the argument before the last (run).
                img=; prev=; for a in "$@"; do prev=$img; img=$a; done; printf '%s\n' "$prev" > "$d/image" ;;
        esac ;;
    stop) printf 'exited\n' > "$d/state" ;;
    rm) rm -f "$d/state" ;;
esac
exit 0
STUB
cat > "$engine_dir/bin/id" <<'STUB'
#!/bin/sh
case "$1" in
    -u) [ -z "${FIXTURE_UID:-}" ] || { printf '%s\n' "$FIXTURE_UID"; exit 0; } ;;
    -g) [ -z "${FIXTURE_GID:-}" ] || { printf '%s\n' "$FIXTURE_GID"; exit 0; } ;;
esac
PATH=/usr/bin:/bin exec id "$@"
STUB
# macOS: uname says Darwin when FIXTURE_OS asks for it; open "starts" the Docker app.
cat > "$engine_dir/bin/uname" <<'STUB'
#!/bin/sh
case "$1" in -s) printf '%s\n' "${FIXTURE_OS:-Linux}" ;; -m) printf 'x86_64\n' ;; *) exec /usr/bin/uname "$@" ;; esac
STUB
cat > "$engine_dir/bin/open" <<'STUB'
#!/bin/sh
printf '%s\n' "open $*" >> "$FIXTURE_ENGINE/calls"
touch "$FIXTURE_ENGINE/opened"
STUB
# The updater's service managers, recording how they are called.
for tool in systemctl launchctl loginctl; do
    printf '#!/bin/sh\nprintf "%%s\\n" "%s $*" >> "$FIXTURE_ENGINE/calls"\n' "$tool" > "$engine_dir/bin/$tool"
done
printf '%s\n' 'case "$*" in *show-environment*) [ -n "${FIXTURE_SYSTEMD:-}" ] || exit 1 ;; esac' >> "$engine_dir/bin/systemctl"
printf '%s\n' 'case "$*" in *Linger*) echo no ;; esac' >> "$engine_dir/bin/loginctl"
chmod +x "$engine_dir/bin/systemctl" "$engine_dir/bin/launchctl" "$engine_dir/bin/loginctl"
chmod +x "$engine_dir/bin/uname" "$engine_dir/bin/open"
chmod +x "$engine_dir/bin/docker" "$engine_dir/bin/id"
cp "$engine_dir/bin/docker" "$engine_dir/bin/podman"
wrapper="$fixture_home/.local/bin/kinetic"
wrap() {
    rm -f "$engine_dir/calls"
    FIXTURE_ENGINE="$engine_dir" HOME="$fixture_home" PATH="$engine_dir/bin:/usr/bin:/bin" KINETIC_UPDATER="${FIXTURE_UPDATER-none}" KINETIC_CONTAINER=kinetic-node XDG_CONFIG_HOME= TZ=Europe/Berlin TERM=xterm COLORTERM=truecolor "$shell" "$wrapper" "$@" > "$engine_dir/out" 2>&1
}
# The same with standard output and error apart, for what scripts read (kinetic status --json | jq).
wrap_split() {
    rm -f "$engine_dir/calls"
    FIXTURE_ENGINE="$engine_dir" HOME="$fixture_home" PATH="$engine_dir/bin:/usr/bin:/bin" KINETIC_UPDATER="${FIXTURE_UPDATER-none}" XDG_CONFIG_HOME= TZ=Europe/Berlin TERM=xterm COLORTERM=truecolor "$shell" "$wrapper" "$@" > "$engine_dir/stdout" 2> "$engine_dir/stderr"
}
calls="$engine_dir/calls"
share="$fixture_home/.local/share/kinetic/node-$version"
common="--init --volume $fixture_home/.kinetic:/home/kinetic/.kinetic"

published="ghcr.io/rayforcedb/kinetic-node:$version"
# kinetic up: without the published image (offline, say) it builds the image once from the
# installed release, checks the setup, then starts the background container.
FIXTURE_PULL=fail wrap up
has "docker pull $published" "$calls"
contains "Could not download $published (Error response from daemon: denied)." "$engine_dir/out"
contains 'Building it from the installed release instead.' "$engine_dir/out"
lacks "docker tag" "$calls"
contains "docker build --quiet --tag kinetic-node:$version --build-arg UID=$(id -u) --build-arg GID=$(id -g) --file $share/Dockerfile $share" "$calls"
contains "docker run $common" "$calls"
# No restrictions inside the container (the engine's default capabilities, sudo), and no host access.
lacks '--cap-drop' "$calls"
lacks 'no-new-privileges' "$calls"
lacks '--privileged' "$calls"
lacks '--network' "$calls"
contains "--env KINETIC_NETWORK=default" "$calls"
contains "--env TZ=Europe/Berlin" "$calls"
# The terminal's colour depth reaches the container, so the TUI draws in the official colours.
contains "--env COLORTERM=truecolor" "$calls"
contains "--rm kinetic-node:$version status --check" "$calls"
contains "--detach --name kinetic-node --restart unless-stopped kinetic-node:$version run" "$calls"
contains 'Kinetic runs in the background' "$engine_dir/out"
check [ "$(stat -c %a "$fixture_home/.kinetic" 2>/dev/null || stat -f %Lp "$fixture_home/.kinetic")" = 700 ]
# Running: commands go into the running container, and up says so.
wrap pause
has "docker exec --interactive --env TERM=xterm --env COLORTERM=truecolor kinetic-node kinetic pause" "$calls"
wrap limits agents 3
has "docker exec --interactive --env TERM=xterm --env COLORTERM=truecolor kinetic-node kinetic limits agents 3" "$calls"
wrap agents enable codex gemini
has "docker exec --interactive --env TERM=xterm --env COLORTERM=truecolor kinetic-node kinetic agents enable codex gemini" "$calls"
wrap status --json --check
has "docker exec --interactive --env TERM=xterm --env COLORTERM=truecolor kinetic-node kinetic status --json --check" "$calls"
# Its JSON reaches standard output as it is, alone (no --tty: not a terminal), and the exit code too.
wrap_split status --json
check [ "$(cat "$engine_dir/stdout")" = '{"paired":true,"node":{"running":true}}' ]
check [ ! -s "$engine_dir/stderr" ]
lacks '--tty' "$calls"
if FIXTURE_CHECK=78 wrap_split status --json --check; then exit 1; else check [ "$?" -eq 78 ]; fi
check [ "$(cat "$engine_dir/stdout")" = '{"paired":true,"node":{"running":true}}' ]
wrap up
contains 'already running' "$engine_dir/out"
lacks 'build' "$calls"
wrap reset --yes || true
contains 'kinetic down first' "$engine_dir/out"
# kinetic down stops it and hands the work back; then commands run in a one-off container.
wrap down
has "docker stop --time 30 kinetic-node" "$calls"
has "docker rm -f kinetic-node" "$calls"
wrap status
contains "--rm --interactive kinetic-node:$version status" "$calls"
# Stopped: status --json runs in a one-off container, with the same JSON-only output and exit code.
wrap_split status --json
contains "--rm --interactive kinetic-node:$version status --json" "$calls"
lacks '--tty' "$calls"
check [ "$(cat "$engine_dir/stdout")" = '{"paired":true,"node":{"running":false}}' ]
check [ ! -s "$engine_dir/stderr" ]
if FIXTURE_CHECK=78 wrap_split status --json --check; then exit 1; else check [ "$?" -eq 78 ]; fi
contains "--rm --interactive kinetic-node:$version status --json --check" "$calls"
wrap agents login opencode
contains "--rm --interactive kinetic-node:$version agents login opencode" "$calls"
lacks 'docker build' "$calls"
# Not set up yet: up refuses instead of starting a container that cannot work.
FIXTURE_CHECK=78 wrap up || true
contains 'Not set up yet: run kinetic first.' "$engine_dir/out"
lacks '--detach' "$calls"
# By default the release's published image is pulled and tagged for this version, no build.
wrap down
rm -f "$engine_dir/images/"*
FIXTURE_UID=1000 FIXTURE_GID=1000 wrap status
has "docker image inspect kinetic-node:$version" "$calls"
has "docker pull $published" "$calls"
has "docker tag $published kinetic-node:$version" "$calls"
contains "--rm --interactive kinetic-node:$version status" "$calls"
lacks 'docker build' "$calls"
lacks 'installed release instead' "$engine_dir/out"
# Once there, it is used as it is.
FIXTURE_UID=1000 FIXTURE_GID=1000 wrap status
lacks 'docker pull' "$calls"
# Another uid: a layer on the published image renumbers its user; still no build from the sources.
rm -f "$engine_dir/images/"*
FIXTURE_UID=1234 FIXTURE_GID=4321 wrap status
has "docker pull $published" "$calls"
contains "docker build --quiet --tag kinetic-node:$version --file - " "$calls"
lacks "--file $share/Dockerfile" "$calls"
has "FROM $published" "$engine_dir/stdin.Dockerfile"
has 'RUN groupmod --non-unique --gid 4321 kinetic && usermod --non-unique --uid 1234 --gid 4321 kinetic && chown -R 1234:4321 /home/kinetic' "$engine_dir/stdin.Dockerfile"
has 'USER kinetic' "$engine_dir/stdin.Dockerfile"
# A pull that fails falls back to building from the installed release.
rm -f "$engine_dir/images/"*
FIXTURE_PULL=fail wrap status
has "docker pull $published" "$calls"
contains "docker build --quiet --tag kinetic-node:$version --build-arg UID=$(id -u) --build-arg GID=$(id -g) --file $share/Dockerfile $share" "$calls"
contains 'Building it from the installed release instead.' "$engine_dir/out"
# A checkout builds from its sources and pulls nothing.
rm -f "$engine_dir/images/"*
mkdir -p "$fixture_dir/checkout/packaging/node"
cp "$packaging_dir/node/Dockerfile" "$fixture_dir/checkout/packaging/node/"
KINETIC_SOURCE="$fixture_dir/checkout" wrap status
contains "docker build --quiet --tag kinetic-node:dev " "$calls"
contains "--file $fixture_dir/checkout/packaging/node/Dockerfile $fixture_dir/checkout" "$calls"
lacks 'docker pull' "$calls"
# KINETIC_IMAGE runs that image as it is.
rm -f "$engine_dir/images/"*
KINETIC_IMAGE=ghcr.io/rayforcedb/kinetic-node:$version wrap status
has "docker image inspect ghcr.io/rayforcedb/kinetic-node:$version" "$calls"
has "docker pull ghcr.io/rayforcedb/kinetic-node:$version" "$calls"
lacks 'docker build' "$calls"
# Podman maps this user into the container.
KINETIC_ENGINE=podman wrap status
contains "podman run $common" "$calls"
contains '--userns=keep-id' "$calls"
# Extra options reach the container.
KINETIC_DOCKER_ARGS='--memory 8g --cpus 4' wrap status
contains '--memory 8g --cpus 4' "$calls"
# On macOS a Docker that is installed but not running is started, and kinetic waits for it.
mkdir -p "$fixture_home/Applications/Docker.app"
rm -f "$engine_dir/opened"
FIXTURE_DOWN=1 FIXTURE_OS=Darwin wrap status
contains 'Docker is not running. Starting Docker' "$engine_dir/out"
contains 'open -a Docker' "$calls"
rm -f "$engine_dir/opened"
# Starting it is progress for a person, not output: status --json keeps standard output to the one
# JSON line (kinetic status --json | jq), the progress goes to standard error, the exit code stays.
FIXTURE_DOWN=1 FIXTURE_OS=Darwin wrap_split status --json
check [ "$(cat "$engine_dir/stdout")" = '{"paired":true,"node":{"running":false}}' ]
check [ "$(wc -l < "$engine_dir/stdout" | tr -d '[:space:]')" = 1 ]
has 'Docker is not running. Starting Docker...' "$engine_dir/stderr"
has 'Docker is running.' "$engine_dir/stderr"
contains 'open -a Docker' "$calls"
contains "--rm --interactive kinetic-node:$version status --json" "$calls"
rm -f "$engine_dir/opened"
if FIXTURE_DOWN=1 FIXTURE_OS=Darwin FIXTURE_CHECK=78 wrap_split status --json --check; then exit 1; else check [ "$?" -eq 78 ]; fi
check [ "$(cat "$engine_dir/stdout")" = '{"paired":true,"node":{"running":false}}' ]
has 'Docker is not running. Starting Docker...' "$engine_dir/stderr"
rm -f "$engine_dir/opened"
# Already running (warm): nothing is started and nothing but the JSON is printed.
FIXTURE_OS=Darwin wrap_split status --json
check [ "$(cat "$engine_dir/stdout")" = '{"paired":true,"node":{"running":false}}' ]
check [ ! -s "$engine_dir/stderr" ]
lacks 'open -a' "$calls"
# On Linux it says to start it.
if FIXTURE_DOWN=1 wrap status; then exit 1; fi
contains 'installed but not running' "$engine_dir/out"
rmdir "$fixture_home/Applications/Docker.app"
# Without docker or podman it says what to install.
if FIXTURE_ENGINE="$engine_dir" HOME="$fixture_home" PATH=/nonexistent "$shell" "$wrapper" up > "$engine_dir/out" 2>&1; then exit 1; fi
contains 'install Docker' "$engine_dir/out"
wrap nonsense || true
contains 'Usage: kinetic' "$engine_dir/out"
# The network: default unless the owner chooses this computer's, which applies from the next start.
wrap network
contains 'Network: default.' "$engine_dir/out"
wrap network host
check [ "$(cat "$fixture_home/.kinetic/network")" = host ]
contains 'Network: host from the next start.' "$engine_dir/out"
lacks 'docker run' "$calls"
wrap network
contains 'Network: host.' "$engine_dir/out"
wrap up
contains '--network host' "$calls"
contains '--env KINETIC_NETWORK=host' "$calls"
wrap network default
contains 'kinetic down, then kinetic up' "$engine_dir/out"
wrap down
wrap status
lacks '--network' "$calls"
contains '--env KINETIC_NETWORK=default' "$calls"
KINETIC_ENGINE=podman wrap network host
KINETIC_ENGINE=podman wrap status
contains 'podman run' "$calls"
contains '--network host' "$calls"
wrap network default
wrap network bridge || true
contains 'Usage: kinetic' "$engine_dir/out"

# ---------- updates ----------
# The mode: automatic unless turned off, in ~/.kinetic/update, which the node reads.
wrap update off
check [ "$(cat "$fixture_home/.kinetic/update")" = off ]
contains 'Updates: off.' "$engine_dir/out"
wrap update auto
check [ "$(cat "$fixture_home/.kinetic/update")" = auto ]
wrap update sometimes || true
contains 'Usage: kinetic' "$engine_dir/out"
# kinetic up starts the updater as a systemd user service on Linux, and kinetic down removes it.
wrap down
FIXTURE_UPDATER= FIXTURE_SYSTEMD=1 wrap up
unit="$fixture_home/.config/systemd/user/kinetic-updater.service"
check [ -f "$unit" ]
has "ExecStart=\"$fixture_home/.local/bin/kinetic\" updater" "$unit"
has 'Restart=on-failure' "$unit"
has "Environment=\"HOME=$fixture_home\"" "$unit"
has 'WantedBy=default.target' "$unit"
has 'systemctl --user daemon-reload' "$calls"
has 'systemctl --user enable kinetic-updater.service' "$calls"
has 'systemctl --user restart kinetic-updater.service' "$calls"
contains 'loginctl enable-linger' "$engine_dir/out"
FIXTURE_UPDATER=systemd wrap down
has 'systemctl --user disable --now kinetic-updater.service' "$calls"
check [ ! -e "$unit" ]
# On macOS, a launchd agent.
FIXTURE_OS=Darwin FIXTURE_UPDATER= wrap up
plist="$fixture_home/Library/LaunchAgents/com.rayforcedb.kinetic.updater.plist"
check [ -f "$plist" ]
contains "<string>$fixture_home/.local/bin/kinetic</string><string>updater</string>" "$plist"
contains '<key>KeepAlive</key>' "$plist"
contains "launchctl bootstrap gui/$(id -u) $plist" "$calls"
FIXTURE_OS=Darwin wrap down
contains "launchctl bootout gui/$(id -u)/com.rayforcedb.kinetic.updater" "$calls"
check [ ! -e "$plist" ]
# kinetic update: the release's installer, verified against its SHA256SUMS, then the node drains
# (await-update --now), stops, and starts on the new image.
cp "$install_tools/curl" "$engine_dir/bin/curl"
export FIXTURE_RELEASE="$fixture_dir/release-clean"
wrap up
printf 'kinetic-node:0.0.1\n' > "$engine_dir/image"
wrap update
has "docker exec kinetic-node kinetic await-update --now" "$calls"
has "docker stop --time 30 kinetic-node" "$calls"
contains "--detach --name kinetic-node --restart unless-stopped kinetic-node:$version run" "$calls"
check [ "$(grep -n 'await-update --now' "$calls" | cut -d: -f1)" -lt "$(grep -n 'docker stop' "$calls" | cut -d: -f1)" ]
contains "Installed kinetic $version" "$engine_dir/out"
contains "Updated to Kinetic $version" "$engine_dir/out"
# --now hands running tasks back at once instead of waiting.
printf 'kinetic-node:0.0.1\n' > "$engine_dir/image"
wrap update --now
lacks 'await-update' "$calls"
has "docker stop --time 30 kinetic-node" "$calls"
# Already on it: nothing stops.
wrap update
contains 'is the latest, and it is what runs' "$engine_dir/out"
lacks 'docker stop' "$calls"
# A tampered installer changes nothing.
cp -R "$fixture_dir/release-clean" "$fixture_dir/release-bad"
printf '%s\n' '# tampered' >> "$fixture_dir/release-bad/install.sh"
printf 'kinetic-node:0.0.1\n' > "$engine_dir/image"
if FIXTURE_RELEASE="$fixture_dir/release-bad" wrap update; then exit 1; fi
contains 'SHA-256 mismatch for install.sh' "$engine_dir/out"
check [ ! -e "$calls" ]
check [ "$(sh "$wrapper" version)" = "$version" ]
# A container Docker keeps restarting: kinetic and kinetic status say so, how often, and why the node
# stopped last (its ~/.kinetic/exits.log), instead of failing on docker exec.
printf 'restarting\n' > "$engine_dir/state"; printf '17\n' > "$engine_dir/restarts"
printf '%s\n' '2026-12-17T08:00:00.000Z Kinetic 1.3.2 · Exited with code 0: SIGTERM received' > "$fixture_home/.kinetic/exits.log"
if wrap dashboard; then exit 1; fi
contains 'restarting (Docker restarted it 17 times)' "$engine_dir/out"
contains 'Its last stop: 2026-12-17T08:00:00.000Z Kinetic 1.3.2 · Exited with code 0: SIGTERM received' "$engine_dir/out"
lacks 'docker exec' "$engine_dir/calls"
wrap status
contains 'restarted it 17 times' "$engine_dir/out"
contains 'docker run' "$engine_dir/calls"
lacks 'docker exec' "$engine_dir/calls"
rm -f "$engine_dir/restarts" "$fixture_home/.kinetic/exits.log"
# The updater: the node says it is ready, the updater installs and restarts it, then runs the new
# kinetic's updater, which stops when the container is gone.
sed "s/^version='$version'\$/version='0.0.1'/" "$wrapper" > "$wrapper.old" && cat "$wrapper.old" > "$wrapper" && rm -f "$wrapper.old"
check [ "$(sh "$wrapper" version)" = 0.0.1 ]
printf 'running\n' > "$engine_dir/state"; printf 'kinetic-node:0.0.1\n' > "$engine_dir/image"; rm -f "$engine_dir/awaits"
wrap updater
contains 'The node is ready to update.' "$engine_dir/out"
contains "Updated to Kinetic $version" "$engine_dir/out"
contains 'The Kinetic container is gone' "$engine_dir/out"
has "docker exec kinetic-node kinetic await-update" "$calls"
check [ "$(sh "$wrapper" version)" = "$version" ]
# The node asked, yet the release installs nothing newer (the hub announced one GitHub has not
# published): the node hears so and goes back to work without a restart, and the updater waits on it
# again after a short pause instead of sleeping for hours.
printf 'running\n' > "$engine_dir/state"; printf 'kinetic-node:%s\n' "$version" > "$engine_dir/image"; rm -f "$engine_dir/awaits"
export KINETIC_UPDATER_PAUSE=0
wrap updater
unset KINETIC_UPDATER_PAUSE
contains 'The node is ready to update.' "$engine_dir/out"
contains "Kinetic $version is the latest, and it is what runs." "$engine_dir/out"
has "docker exec kinetic-node kinetic await-update --none $version" "$calls"
lacks 'docker stop' "$calls"
check [ "$(grep -c 'kinetic await-update$' "$calls")" -eq 2 ]
contains 'The Kinetic container is gone' "$engine_dir/out"
lacks 'sleep 21600' "$wrapper"

# Start with the previous wrapper and let the installer replace it under the dashboard.
sed "s/^version='$version'\$/version='0.0.1'/" "$wrapper" > "$wrapper.old"
cat "$wrapper.old" > "$wrapper"
FIXTURE_ENGINE="$engine_dir" FIXTURE_PTY="$packaging_dir/dashboard-test.py" HOME="$fixture_home" \
    PATH="$engine_dir/bin:/usr/bin:/bin" KINETIC_ENGINE=docker KINETIC_UPDATER=none XDG_DATA_HOME= \
    python3 "$packaging_dir/dashboard-test.py" "$wrapper"

sh "$packaging_dir/hub-update-test.sh"
printf '%s\n' 'Offline packaging fixtures passed.'
