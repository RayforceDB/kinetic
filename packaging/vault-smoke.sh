#!/bin/sh
set -eu

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

os=$(uname -s)
case "$os" in
    Linux)
        [ "$#" -eq 0 ] || fail 'On Linux, run vault-smoke.sh without arguments.'
        for tool in dbus-daemon dbus-send gnome-keyring-daemon; do
            command -v "$tool" >/dev/null 2>&1 || fail "Isolated vault requires $tool."
        done
        ;;
    Darwin)
        [ "$#" -eq 1 ] && [ "$1" = --disposable-macos-vm ] ||
            fail 'Use --disposable-macos-vm only in a fresh disposable macOS VM.'
        ;;
    *) fail 'Isolated vault smoke test supports Linux and macOS.' ;;
esac
command -v bun >/dev/null 2>&1 || fail 'Building the vault fixture requires Bun.'

packaging_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
umask 077
work_dir=$(mktemp -d /tmp/kinetic-vault.XXXXXX)
bus_pid=
keyring_pid=
cleanup() {
    for pid in "$keyring_pid" "$bus_pid"; do
        if [ -n "$pid" ]; then
            kill "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
        fi
    done
    rm -rf "$work_dir"
}
trap cleanup 0
trap 'exit 1' HUP INT TERM
cd "$work_dir"
mkdir home config data cache runtime control

env -i PATH="$PATH" HOME="$work_dir/home" bun build --compile \
    --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --outfile="$work_dir/vault-smoke" "$packaging_dir/vault-smoke.ts" >/dev/null 2>&1 ||
    fail 'Could not compile the standalone vault fixture.'

if [ "$os" = Darwin ]; then
    # Keychain Services uses the VM user's security session.
    env -i KINETIC_VAULT_SMOKE=disposable-macos-vm "$work_dir/vault-smoke"
    exit
fi

# No service activation directories or includes from the host session.
cat > bus.conf <<EOF
<busconfig>
  <type>session</type>
  <listen>unix:path=$work_dir/bus</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*"/>
    <allow receive_sender="*"/>
    <allow own="*"/>
  </policy>
</busconfig>
EOF
bus_address="unix:path=$work_dir/bus"
env -i PATH="$PATH" HOME="$work_dir/home" \
    dbus-daemon --nofork --config-file="$work_dir/bus.conf" >/dev/null 2>&1 &
bus_pid=$!

attempts=0
until [ -S "$work_dir/bus" ]; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 50 ] || fail 'The private D-Bus session did not start.'
    sleep 0.1
done

# A public fixture password initializes the temporary default keyring.
env -i PATH="$PATH" HOME="$work_dir/home" XDG_CONFIG_HOME="$work_dir/config" \
    XDG_DATA_HOME="$work_dir/data" XDG_CACHE_HOME="$work_dir/cache" \
    XDG_RUNTIME_DIR="$work_dir/runtime" DBUS_SESSION_BUS_ADDRESS="$bus_address" \
    DBUS_SYSTEM_BUS_ADDRESS="unix:path=$work_dir/no-system-bus" \
    gnome-keyring-daemon --foreground --components=secrets --unlock \
    --control-directory="$work_dir/control" >/dev/null 2>&1 <<'EOF' &
disposable-vault-fixture
EOF
keyring_pid=$!

attempts=0
until env -i PATH="$PATH" dbus-send --bus="$bus_address" --print-reply --reply-timeout=500 \
    --dest=org.freedesktop.secrets /org/freedesktop/secrets \
    org.freedesktop.Secret.Service.ReadAlias string:default >/dev/null 2>&1; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 50 ] || fail 'The private Secret Service did not start.'
    sleep 0.1
done

env -i HOME="$work_dir/home" XDG_RUNTIME_DIR="$work_dir/runtime" \
    DBUS_SESSION_BUS_ADDRESS="$bus_address" DBUS_SYSTEM_BUS_ADDRESS="unix:path=$work_dir/no-system-bus" \
    KINETIC_VAULT_SMOKE=private-linux-bus "$work_dir/vault-smoke"
