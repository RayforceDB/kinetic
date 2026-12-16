#!/bin/bash
# Run as root from a trusted root-owned full release checkout. Only the
# stock HUB.md systemd installation, with no other writers, is supported.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
fail() { echo "migrate: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 0 && $(uname -s) == Linux ]] || fail 'run as root on Linux, without arguments'
unit=kinetic-hub.service
fragment=/etc/systemd/system/$unit
drop=$fragment.d/managed.conf
user=kinetic-hub
config=/etc/kinetic-hub/hub.env
state=/var/lib/kinetic-hub
db=$state/hub.db
managed=$state/managed
bun=/usr/local/bin/bun
exec 9>/run/kinetic-hub-migrate.lock
flock -n 9 || fail 'migration already running'
uid=$(id -u "$user")
[[ $uid != 0 && $(id -gn "$user") == "$user" && -x $bun && -x /usr/bin/flock ]] || fail 'check service account, Bun and flock'

# Never run Git as root against a service-controlled repository. Don't give
# service commands a cwd inside the private installer tree, or the lock fd.
clean=(env -i PATH=/usr/bin:/bin HOME=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file GIT_NO_REPLACE_OBJECTS=1)
service() ( cd / && exec runuser -u "$user" -- "${clean[@]}" "$@" 9>&- )
repo() { "${clean[@]}" /usr/bin/git -c core.hooksPath=/dev/null "$@"; }
[[ -O . && -O .git && -d .git && -O packaging/hub/migrate.sh && $(repo rev-parse --is-shallow-repository) == false ]] || fail 'need a root-owned full Git checkout'
dirty=$(repo status --porcelain --ignored --untracked-files=all)
sha=$(repo rev-parse --verify HEAD)
[[ -z $dirty && $sha =~ ^[0-9a-f]{40}$ ]] || fail 'need a clean release checkout'

property() { systemctl show "$unit" --property="$1" --value; }
standard() {
  [[ -f $fragment && ! -L $fragment && -O $fragment && $(property FragmentPath) == "$fragment" &&
     $(property NeedDaemonReload) == no && $(property User) == "$user" && $(property Group) == "$user" ]] &&
    cmp -s packaging/hub/kinetic-hub.service "$fragment" &&
    paths=$(property DropInPaths) && [[ $paths == "$1" ]]
}
active() { [[ $(property ActiveState) == active && $(property SubState) == running ]]; }
absent() { [[ ! -e $1 && ! -L $1 ]]; }
private() { [[ ! -L $1 && $(stat -c %u:%a "$1") == "$uid:$2" ]]; }
cat_drop() {
  cat <<UNIT
[Service]
ExecStart=
ExecStart=/usr/bin/flock --nonblock --no-fork $managed/instance.lock $bun --no-env-file --no-install $managed/bootstrap/src/hub/managed.ts $managed
KillMode=control-group
UNIT
}

# Accept the simple, single-line EnvironmentFile syntax emitted by init.
# Reject overrides, ambiguous quoting/continuations and unknown keys rather
# than approximating systemd's parser. Never return file contents to root.
check_config() {
  private "${config%/*}" 700 && private "$config" 600 && [[ -f $config ]] &&
  service "$bun" --no-install --no-env-file -e '
    const [file,db]=process.argv.slice(1), keys=new Set();
    for(const line of require("fs").readFileSync(file,"utf8").split("\n")){
      if(!/^[\x20-\x7e]*$/.test(line)||line.includes("\\")) process.exit(1);
      if(!line.trim()||line.trimStart().startsWith("#")) continue;
      const m=/^KINETIC_HUB_(DB|ORIGIN|LISTEN|TRUST_PROXY|TLS_CERT|TLS_KEY|GITHUB_CLIENT_ID|GITHUB_MIN_AGE_DAYS|GITHUB_ALLOW|GITHUB_APP_ID|GITHUB_APP_KEY|GITHUB_WEBHOOK_SECRET|GITHUB_CLIENT_SECRET|GITHUB_CLIENT_SECRET_FILE|OPERATORS|OPERATOR_VERIFIER|OPERATOR_VERIFIER_FILE|RELEASE_CHECK)=([^\x27" ]+)$/.exec(line);
      if(!m||keys.has(m[1])) process.exit(1);
      const [,key,value]=m;
      keys.add(key);
      if(key==="DB"&&value!==db) process.exit(1);
      if(/(_KEY|_CERT|_FILE)$/.test(key)&&!value.startsWith("/")) process.exit(1);
    }
    if(!keys.has("ORIGIN")) process.exit(1);
  ' "$config" "$db" >/dev/null 2>&1
}
check_config || fail 'unsupported hub.env or permissions; see HUB.md'
[[ -d $state ]] && private "$state" 700 || fail 'expected private stock state directory'
[[ ! -L $fragment.d && ( ! -e $fragment.d || ( -d $fragment.d && -O $fragment.d ) ) ]] || fail 'unsafe drop-in directory'
receipt() { service test ! -L "$managed/$1" && service test -f "$managed/$1" && service cmp -s "$managed/$1" - <<<"$2"; }
if ! absent "$drop"; then
  # Re-running the installer is not an update request. Managed updates may
  # already have moved the serving pin past the original bootstrap revision.
  standard "$drop" && [[ -O $drop && ! -L $drop && -f $drop && ! -L $managed ]] &&
    { cat_drop | cmp -s "$drop" - || { cat_drop; echo Environment=KINETIC_MANAGED_AUTO=false; } | cmp -s "$drop" -; } || fail 'custom unit or drop-in'
  [[ -f $managed/ready && ! -L $managed/ready ]] || fail "missing managed readiness receipt"
  current=$(service head -c 41 "$managed/ready") || fail 'managed installation not ready'
  [[ $current =~ ^[0-9a-f]{40}$ ]] && receipt activated "$current" && receipt ready "$current" && active || fail 'inspect existing managed installation'
  echo "Already managed ($current)"
  exit 0
fi
standard '' && active && absent "$managed" && [[ -x /usr/local/bin/kinetic-hub ]] || fail 'expected running stock service, no overrides or managed state'

# Mirror update-child.ts. Repeat offline to close the admission race.
idle() {
  local file
  for file in "$db" "$db-wal" "$db-shm"; do
    if [[ $file != "$db" ]] && absent "$file"; then continue; fi
    [[ -f $file && ! -L $file && $(stat -c %u:%h "$file") == "$uid:1" ]] || fail 'unsafe database or sidecar'
  done
  absent "$db-journal" || fail 'unexpected SQLite journal'
  service "$bun" --no-install --no-env-file -e '
    const db=new (require("bun:sqlite").Database)(process.argv[1],{readonly:true});
    db.run("PRAGMA busy_timeout=5000");
    const busy=db.query(`SELECT 1 FROM attempt WHERE outcome IS NULL
      UNION ALL SELECT 1 FROM task WHERE state IN (\x27waiting\x27,\x27assigned\x27) LIMIT 1`).get();
    if(busy||process.argv[2]==="offline"&&db.query("PRAGMA quick_check").get().quick_check!=="ok") process.exit(1);
    db.close();
  ' "$db" "$1" >/dev/null 2>&1 || fail 'hub busy or database unreadable; drain work and check database'
}
idle live

stage=$(mktemp -d /var/tmp/kinetic-migrate.XXXXXXXX)
backup= tmp= stopped=no seeded=no installed=no started=no
# The service account performs *all* writes under its state directory. Keep
# the offline snapshot outside it and stage restores before replacing files.
restore() {
  local dir file
  dir=$(service mktemp -d "$state/.restore.XXXXXXXX") || return 1
  for file in "$backup"/hub.db*; do
    service bash -c 'umask 077; cat > "$1"' _ "$dir/${file##*/}" <"$file" || return 1
  done
  service bash -ec 'rm -f -- "$1-wal" "$1-shm" "$1-journal"; mv -fT "$2/hub.db" "$1";
    for side in -wal -shm; do if [[ -f $2/hub.db$side ]]; then mv -T "$2/hub.db$side" "$1$side"; fi; done
    rmdir "$2"' _ "$db" "$dir"
}
# Confirmed absence alone authorizes rollback, and only after systemd has stopped all
# writers. Any receipt (even malformed), or uncertainty, preserves new state.
uncommitted() {
  service "$bun" --no-env-file --no-install -e '
    const fs=require("fs"), dir=process.argv[1];
    if(!fs.lstatSync(dir).isDirectory()) process.exit(1);
    const entries=fs.readdirSync(dir);
    if(!entries.includes("initial")||entries.includes("activated")||entries.includes("ready")) process.exit(1);
  ' "$managed" >/dev/null 2>&1
}
recover() {
  if [[ $started == yes ]]; then
    uncommitted || return 1
    systemctl stop "$unit" || return 1
  fi
  [[ $(property ActiveState) == inactive ]] || return 1
  if [[ $seeded == yes ]] && ! absent "$managed"; then uncommitted || return 1; fi
  if [[ $started == yes ]]; then
    [[ -d $managed ]] && restore || return 1
  fi
  if [[ $installed == yes ]]; then
    rm -f -- "$drop" && systemctl daemon-reload || return 1
  fi
  if [[ $seeded == yes ]]; then service rm -rf -- "$managed" || return 1; fi
  standard '' && systemctl start "$unit" && active
}
cleanup() {
  local status=$?
  trap - EXIT
  trap '' HUP INT TERM
  if [[ $stopped == yes ]]; then
    if recover; then echo 'migrate: previous service restored' >&2
    else echo "migrate: activation possible or recovery failed; inspect service and backup $backup; do not blindly restore" >&2; fi
  fi
  if [[ -n $tmp ]]; then rm -f -- "$tmp"; fi
  rm -rf -- "$stage"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Finish cloning and chown before granting traversal. No dependency on the
# installer directory being accessible to the service, or on its lifetime.
repo clone -q --template= --no-local --no-tags --single-branch -- "$PWD" "$stage/source"
[[ $(repo -C "$stage/source" rev-parse HEAD) == "$sha" ]] || fail 'source changed'
chown -R "$user:$user" "$stage/source"
chmod 711 "$stage"
service "$bun" --version >/dev/null
idle live
stopped=yes
systemctl stop "$unit"
[[ $(property ActiveState) == inactive ]] || fail 'could not stop service'
idle offline
check_config && standard '' && absent "$managed" || fail 'installation changed'
mkdir -p /var/backups/
backup=$(mktemp -d /var/backups/kinetic-hub.XXXXXXXX)
echo "Offline backup: $backup"
for file in "$db" "$db-wal" "$db-shm"; do
  if absent "$file" && [[ $file == "$db-"* ]]; then continue; fi
  service cat -- "$file" >"$backup/${file##*/}"
  service cmp -s "$file" - <"$backup/${file##*/}"
done
cp -- "$fragment" "$backup/$unit"
sync -f "$backup"
seeded=yes
service bash -ec 'cd "$1"; exec bash packaging/hub/bootstrap.sh "$2"' _ "$stage/source" "$state"
receipt initial "$sha" && uncommitted || fail 'unexpected bootstrap state'
mkdir -p -- "$fragment.d"
tmp=$(mktemp "$fragment.d/.migration.XXXXXXXX")
cat_drop >"$tmp"
chmod 644 "$tmp"
installed=yes
mv -T -- "$tmp" "$drop"
systemctl daemon-reload
standard "$drop" && check_config || fail 'unexpected unit or configuration'
started=yes
systemctl start "$unit"
# The supervisor allows five minutes for migration. ActiveState alone is
# not sufficient: Type=simple reports running before the child is usable.
deadline=$((SECONDS+330))
while (( SECONDS < deadline )); do
  active || fail 'managed service exited before readiness'
  if receipt activated "$sha" && receipt ready "$sha" && active; then
    stopped=no
    echo "Managed hub ready ($sha)"
    exit 0
  fi
  sleep 1
done
fail 'timed out waiting for managed readiness'
