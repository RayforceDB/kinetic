#!/bin/sh
# Offline fixtures for the hub's host command and updater (packaging/hub/kinetic-hub). docker, curl,
# id, systemctl and sleep are stand-ins: nothing is downloaded and no container runs.
set -eu
packaging_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
fx=$(mktemp -d)
trap 'rm -rf "$fx"' 0
trap 'exit 1' HUP INT TERM
check() { "$@" || { printf 'Check failed: %s\n' "$*" >&2; exit 1; }; }
contains() { grep -F -- "$1" "$2" >/dev/null || { printf 'Expected %s in %s:\n' "$1" "$2" >&2; cat "$2" >&2; exit 1; }; }

hub="$fx/hub" stubs="$fx/stubs" rel="$fx/releases"
mkdir -p "$hub/data/update" "$hub/data/backups" "$hub/config" "$stubs" "$fx/units" "$fx/bin" "$rel"
cp "$packaging_dir/hub/docker-compose.yml" "$packaging_dir/hub/Caddyfile" "$hub/"
printf 'KINETIC_HUB_DOMAIN=hub.example.org\nKINETIC_HUB_VERSION=1.1.0\nKINETIC_HUB_PORT=8080\nCOMPOSE_PROFILES=caddy\nKINETIC_HUB_AUTO_UPDATE=true\n' > "$hub/.env"
printf 'db written by 1.1.0\n' > "$hub/data/hub.db"
sed "s#@DIR@#$hub#g" "$packaging_dir/hub/kinetic-hub" > "$fx/bin/kinetic-hub"
chmod 755 "$fx/bin/kinetic-hub"
: > "$fx/running"

# A release: its bundle and SHA256SUMS, served by the curl stand-in.
release() {
    mkdir -p "$rel/v$1/b/systemd"
    cp "$packaging_dir/hub/docker-compose.yml" "$packaging_dir/hub/Caddyfile" "$rel/v$1/b/"
    sed "s/^# kinetic-hub: runs/# kinetic-hub $1: runs/" "$packaging_dir/hub/kinetic-hub" > "$rel/v$1/b/kinetic-hub"
    cp "$packaging_dir"/hub/systemd/* "$rel/v$1/b/systemd/"
    (cd "$rel/v$1/b" && tar -cf - . | gzip -n) > "$rel/v$1/kinetic-hub-docker.tar.gz"
    (cd "$rel/v$1" && sha256sum kinetic-hub-docker.tar.gz) > "$rel/v$1/SHA256SUMS"
}
latest() { printf '%s\n' "$1" > "$fx/latest"; }

cat > "$stubs/curl" <<STUB
#!/bin/sh
out= url=
while [ \$# -gt 0 ]; do
    case "\$1" in -o) out=\$2; shift ;; -w|--proto|--proto-redir|--max-time) shift ;; -*) ;; *) url=\$1 ;; esac
    shift
done
case "\$url" in
    https://fake/releases/latest) printf 'https://github.com/RayforceDB/kinetic/releases/tag/v%s' "\$(cat "$fx/latest")" ;;
    https://fake/releases/download/*) cp "$rel/\${url#https://fake/releases/download/}" "\$out" ;;
    *) exit 22 ;;
esac
STUB
# The hub's container: "running" holds the version it runs; versions listed in "bad" never get healthy.
cat > "$stubs/docker" <<STUB
#!/bin/sh
printf '%s\n' "\$*" >> "$fx/docker.log"
version() { sed -n 's/^KINETIC_HUB_VERSION=//p' .env | tail -n 1; }
# A compose file from elsewhere is read with this install's .env only through --project-directory.
if [ "\$1 \$2" = 'compose -f' ]; then echo 'required variable KINETIC_HUB_DOMAIN is missing a value' >&2; exit 1; fi
if [ "\$1 \$2" = 'compose --project-directory' ]; then
    [ -f "\$3/.env" ] || { echo "no .env in \$3" >&2; exit 1; }
    a=\$1; shift 5; set -- "\$a" "\$@"
fi
case "\$1 \$2" in
    'compose pull') [ ! -e "$fx/pull-fail" ] ;;
    'compose ps') [ -s "$fx/running" ] && echo cid; true ;;
    'compose up') v=\${KINETIC_HUB_VERSION:-\$(version)}; printf '%s\n' "\$v" > "$fx/running"
        if grep -qx "\$v" "$fx/bad" 2>/dev/null; then
            if [ -d data/hub.rdb ]; then printf 'rdb written by %s\n' "\$v" > data/hub.rdb/CURRENT
            else printf 'db written by %s\n' "\$v" > data/hub.db; mkdir -p data/hub.rdb; printf 'imported by %s\n' "\$v" > data/hub.rdb/CURRENT; fi
        fi ;;
    'compose stop') : > "$fx/running" ;;
    'compose exec') shift 2; [ "\$1" = -T ] && shift; [ "\$1 \$2 \$3" = 'hub kinetic-hub backup' ] || exit 1
        if [ -d data/hub.rdb ]; then cp -a data/hub.rdb "data/backups/\${4##*/}"; else cp data/hub.db "data/backups/\${4##*/}"; fi ;;
    'compose logs') echo 'hub | error: it broke' ;;
    'manifest inspect') v=\${3##*:}; [ ! -e "$fx/pull-fail" ] || [ -e "$fx/published" ] ;;
    'inspect -f') v=\$(cat "$fx/running"); if grep -qx "\$v" "$fx/bad" 2>/dev/null; then echo unhealthy; else echo healthy; fi ;;
    'image rm') ;;
    *) echo "unexpected docker \$*" >&2; exit 1 ;;
esac
STUB
printf '#!/bin/sh\necho 0\n' > "$stubs/id"
printf '#!/bin/sh\nexit 0\n' > "$stubs/systemctl"
printf '#!/bin/sh\nexit 0\n' > "$stubs/sleep"
chmod 755 "$stubs"/*
: > "$fx/bad"

run() {
    PATH="$stubs:$PATH" KINETIC_HUB_RELEASES=https://fake/releases KINETIC_HUB_BIN="$fx/bin/kinetic-hub" \
        KINETIC_HUB_UNITS="$fx/units" KINETIC_HUB_HEALTH_WAIT=60 "$fx/bin/kinetic-hub" "$@"
}
env_is() { check [ "$(sed -n "s/^$1=//p" "$hub/.env" | tail -n 1)" = "$2" ]; }
st="$hub/data/update/status.json"
printf '1.1.0\n' > "$fx/running"

# Up to date.
latest 1.1.0
run update > "$fx/out"
contains 'Up to date: 1.1.0' "$fx/out"
contains '"phase":"idle"' "$st"

# A new release: pulled first, database backed up, files and pin replaced, the old image removed.
release 1.1.1; latest 1.1.1
run update > "$fx/out"
env_is KINETIC_HUB_VERSION 1.1.1
contains 'Updated from 1.1.0 to 1.1.1' "$st"
contains '# kinetic-hub 1.1.1: runs' "$fx/bin/kinetic-hub"
check [ -f "$fx/units/kinetic-hub-update.path" ]
contains "PathExists=$hub/data/update/request" "$fx/units/kinetic-hub-update.path"
check ls -d "$hub"/data/backups/before-1.1.1-*
contains 'image rm ghcr.io/rayforcedb/kinetic-hub:1.1.0' "$fx/docker.log"
check [ "$(cat "$fx/running")" = 1.1.1 ]

# A release that never gets healthy: back to the previous one, its files and its database.
release 1.1.2; latest 1.1.2; printf '1.1.2\n' > "$fx/bad"
printf 'db written by 1.1.1\n' > "$hub/data/hub.db"
if run update > "$fx/out" 2>&1; then echo 'a failed update must exit non-zero' >&2; exit 1; fi
env_is KINETIC_HUB_VERSION 1.1.1
env_is KINETIC_HUB_SKIP 1.1.2
contains '"phase":"rolled-back"' "$st"
contains 'it broke' "$st"
check [ "$(cat "$hub/data/hub.db")" = 'db written by 1.1.1' ]
# The Rayforce database the failed release imported from the file is gone with it.
check [ ! -e "$hub/data/hub.rdb" ]
check [ "$(cat "$fx/running")" = 1.1.1 ]
contains '# kinetic-hub 1.1.1: runs' "$fx/bin/kinetic-hub"

# The timer leaves a rolled-back release alone, and a new major version too.
run update --service > "$fx/out"
env_is KINETIC_HUB_VERSION 1.1.1
contains 'did not start here and was rolled back' "$st"
release 2.0.0; latest 2.0.0; : > "$fx/bad"
run update --service > "$fx/out"
env_is KINETIC_HUB_VERSION 1.1.1
contains 'is a new major version' "$st"

# An image not out yet: automatic updates wait quietly.
release 1.2.0; latest 1.2.0; : > "$fx/pull-fail"
run update --service > "$fx/out"
env_is KINETIC_HUB_VERSION 1.1.1
contains 'not published yet' "$st"
# Published, yet the pull fails: said as it is, not as "not published".
: > "$fx/published"
if run update > "$fx/out" 2>&1; then echo 'a failed pull of a published image must fail' >&2; exit 1; fi
contains 'Could not pull the image for 1.2.0' "$st"
rm "$fx/pull-fail" "$fx/published"

# Automatic updates off: the timer does nothing, but a request from the board updates, to any version.
run update off > "$fx/out"
env_is KINETIC_HUB_AUTO_UPDATE false
latest 2.0.0
run update --service > "$fx/out"
env_is KINETIC_HUB_VERSION 1.1.1
: > "$hub/data/update/request"
run update --service > "$fx/out"
env_is KINETIC_HUB_VERSION 2.0.0
check [ ! -e "$hub/data/update/request" ]
contains '"auto":false' "$st"
env_is KINETIC_HUB_SKIP ''

# Anything else goes to the hub in its container.
: > "$fx/docker.log"
run token list > /dev/null 2>&1 || true
contains 'compose exec -T hub kinetic-hub token list' "$fx/docker.log"
# A hub on Rayforce (hub.rdb): its backup is the directory, and a release that fails gets it back as it was.
mkdir -p "$hub/data/hub.rdb"; printf 'rdb written by 2.0.0\n' > "$hub/data/hub.rdb/CURRENT"
release 2.0.1; latest 2.0.1; printf '2.0.1\n' > "$fx/bad"
if run update > "$fx/out" 2>&1; then echo 'a failed update must exit non-zero' >&2; exit 1; fi
env_is KINETIC_HUB_VERSION 2.0.0
contains '"phase":"rolled-back"' "$st"
check ls -d "$hub"/data/backups/before-2.0.1-*
check [ -d "$(ls -d "$hub"/data/backups/before-2.0.1-* | head -n 1)" ]
check [ "$(cat "$hub/data/hub.rdb/CURRENT")" = 'rdb written by 2.0.0' ]
check [ ! -e "$hub/data/hub.rdb.failed" ]
printf '%s\n' 'Hub updater fixtures passed.'
