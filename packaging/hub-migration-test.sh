#!/bin/bash
# Offline companion to hub-entry-test.mjs. Run unprivileged from a Linux release tree.
set -euo pipefail
[[ $EUID != 0 && $(uname) == Linux ]] || exit 1
umask 077
shopt -s dotglob
runtime=$(type -P bun)
runtime=$(realpath -s -- "$runtime")
cd "$(dirname "$0")/.."
export PATH=/usr/bin:/bin GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
root=$(mktemp -d /tmp/kinetic-test.XXXXXXXX)
trap 'rm -rf -- "$root"' EXIT
unit=kinetic-hub.service
fragment=$root/etc/systemd/system/$unit
drop=$fragment.d/managed.conf
config=$root/etc/kinetic-hub/hub.env
state=$root/var/lib/kinetic-hub
db=$state/hub.db
m=$state/managed
origin=$root/origin
mkdir -p "$origin" "$state" "${config%/*}" "${fragment%/*}" "$root"/{var/tmp,run,usr/local/bin}
# Keep PATH Bun available even under the installer's clean environment.
bun=$root/usr/local/bin/bun
ln -s -- "$runtime" "$bun"
cp packaging/hub/$unit "$fragment"
for line in User=kinetic-hub Group=kinetic-hub EnvironmentFile=/etc/kinetic-hub/hub.env \
 'ExecStart=/usr/local/bin/kinetic-hub serve' StateDirectory=kinetic-hub StateDirectoryMode=0700 UMask=0077; do
  grep -Fxq "$line" "$fragment"
done
ln -s /bin/false "$root/usr/local/bin/kinetic-hub"
echo active > "$root/status"
"$bun" --no-install --no-env-file -e '
  import {init} from "./src/hub/setup";
  import {migrate} from "./src/hub/schema";
  import {Database} from "bun:sqlite";
  const [path,file]=process.argv.slice(1);
  if(await init({path,given:new Map([["origin","https://fixture.invalid"],["db",file]]),
      ask:async()=>"",out:()=>{}})) throw Error("init");
  const db=new Database(file,{create:true}); db.run("PRAGMA journal_mode=WAL"); migrate(db);
  db.run(`INSERT INTO task(id,repo,kind,number,ref,role,title,state,created_at)
          VALUES(1,"example/repo","issue",1,"main","test","original","open",1)`); db.close()' "$config" "$db"
original=$(sha256sum "$config")
[[ $(stat -c %a "$config") == 600 ]]
cat > "$root/control" <<'CONTROL'
sql() {
  "$bun" --no-install --no-env-file -e '
    const db=new (require("bun:sqlite").Database)(process.argv[1]);
    const rows=db.query(process.argv[2]).values(); if(rows.length)console.log(rows.flat().join()); db.close()' "$db" "$1"
}
systemctl() {
  local mode=stock scenario=$(<"$root/case") status=$(<"$root/status")
  if [[ -f $drop ]]; then mode=managed; fi
  if [[ $1 == show ]]; then
    [[ $2 == "$unit" && $4 == --value ]] || return 1
    case ${3#--property=} in
      FragmentPath) echo "$fragment";;
      NeedDaemonReload) echo no;;
      User|Group) echo kinetic-hub;;
      ActiveState) echo "$status";;
      SubState) echo running;;
      DropInPaths) if [[ $mode == managed ]]; then echo "$drop"; fi;;
      *) return 1;;
    esac
    return 0
  fi
  echo "$1 $mode" >> "$root/events"
  if [[ $1 == daemon-reload ]]; then return 0; fi
  [[ $2 == "$unit" ]] || return 1
  case $1 in
    stop)
      echo inactive > "$root/status"
      if [[ $scenario == race && $mode == stock ]]; then sql "UPDATE task SET state='assigned'"; fi
      if [[ $scenario == late && $mode == managed ]]; then cp "$managed/initial" "$managed/activated"; fi;;
    start)
      if [[ $mode == managed ]]; then
        [[ $(readlink "$managed/bootstrap") == releases/"$sha" && -f $managed/bootstrap/src/hub/managed.ts ]] || return 1
        if [[ $scenario == success || $scenario == after ]]; then cp "$managed/initial" "$managed/activated"; fi
        sql "UPDATE task SET title='changed'"
        [[ $scenario == success ]] || return 1
        cp "$managed/initial" "$managed/ready"
      fi
      echo active > "$root/status";;
    *) return 1;;
  esac
}
CONTROL
source "$root/control"
# Redirect host paths, identity checks and service manager only in a private
# synthetic Git release. Run the real bootstrap with just its Bun path changed.
cp -R packaging src board "$origin/"
script=$origin/packaging/hub/migrate.sh
bun_path="s|/usr/local/bin/bun|$bun|g"
sed -i -e "$bun_path" "$script" "$origin/packaging/hub/bootstrap.sh"
sed -i -e "s|/etc/|$root/etc/|g;s|/var/|$root/var/|g;s|/run/|$root/run/|g;s|/usr/local/bin/kinetic-hub|$root/usr/local/bin/kinetic-hub|g" \
  -e 's/\$EUID == 0/$EUID != 0/;s/id -u "$user"/id -u/;s/$(id -gn "$user")/"$user"/' \
  -e 's/exec runuser -u "$user" --/exec/;s/^chown -R "$user:$user"/test -O/' \
  -e "2i root=$root; source $root/control" "$script"
grep -Fxq "root=$root; source $root/control" "$script"
if grep -Eq "^(chown|sudo) |exec runuser|/usr/bin/systemctl" "$script"; then exit 1; fi
git -C "$origin" init -q --template= -b main
git -C "$origin" add .
git -C "$origin" -c user.name=Fixture -c user.email=test@example.invalid commit -qm fixture
pin=$(git -C "$origin" rev-parse HEAD)
# Use the actual piped installer and clean clone; stub only privilege, temp path and remote checks.
sed -e "$bun_path" -e 's/"$(id -u)" = 0/"$(id -u)" != 0/;s/GIT_ALLOW_PROTOCOL=https/GIT_ALLOW_PROTOCOL=file/' \
  -e "s|/var/tmp/|$root/var/tmp/|;s|https://github.com/RayforceDB/kinetic.git|file://$origin|" \
  -e "/^    checked_main() {/,/^    }/c\\    checked_main() { echo $pin:1:1; }" \
  -e '/^case "$(uname -s)" in/,$d' install.sh > "$root/install"
if grep -q "fetch(" "$root/install"; then exit 1; fi
grep -q "file://$origin" "$root/install"
run() {
  local case=$1 message=$2 actions=${3:-} status=0 before backup file
  echo "$case" > "$root/case"
  : > "$root/events"
  before=$(stat -c '%i:%z:%a' "$config")
  sh -s -- --hub < "$root/install" > "$root/log" 2>&1 || status=$?
  if [[ $status != "${4:-1}" || $(<"$root/events") != "$actions" ]] || ! grep -Fq "$message" "$root/log"; then
    cat "$root/log" "$root/events" >&2; exit 1
  fi
  [[ $(sha256sum "$config") == "$original" && $(stat -c '%i:%z:%a' "$config") == "$before" ]]
  [[ -z $(ls -A "$root/var/tmp") && $(ls -A "${config%/*}") == hub.env ]]
  [[ $(find "$root" -type f -name hub.env) == "$config" ]]
  for backup in "$root"/var/backups/kinetic-hub.*; do
    [[ -d $backup ]] || continue
    [[ $(stat -c %a "$backup") == 700 && -f $backup/hub.db && -f $backup/$unit ]]
    for file in "$backup"/*; do
      case ${file##*/} in hub.db|hub.db-wal|hub.db-shm|"$unit") ;; *) echo "unexpected backup: $file" >&2; exit 1;; esac
      [[ $(stat -c %a "$file") == 600 ]]
    done
  done
  echo "ok: $case"
}
chmod 644 "$config"
run config-mode 'unsupported hub.env'
chmod 600 "$config"
chmod 755 "$state"
run state-mode 'private stock state'
chmod 700 "$state"
for mode in waiting assigned; do
  sql "UPDATE task SET state='$mode'"
  run "$mode" 'hub busy'
done
sql "UPDATE task SET state='open'"
sql "INSERT INTO attempt(task,n,node,assigned_at) VALUES(1,1,'test',1)"
run attempt 'hub busy'
sql "UPDATE attempt SET outcome='done'"
run race 'hub busy' $'stop stock\nstart stock'
[[ $(sql 'SELECT state FROM task') == assigned ]]
sql "UPDATE task SET state='open'"
start=$'stop stock\ndaemon-reload managed\nstart managed'
run before 'previous service restored' "$start"$'\nstop managed\ndaemon-reload stock\nstart stock'
[[ ! -e $m && ! -e $drop && $(sql 'SELECT title FROM task') == original ]]
cmp "$root"/var/backups/kinetic-hub.*/hub.db "$db"
for case in after late success; do
  if [[ $case == success ]]; then
    run success "Managed hub ready ($pin)" "$start" 0
    run repeat "Already managed ($pin)" '' 0
    cp -p "$drop" "$root/original-drop"
    echo Environment=KINETIC_MANAGED_AUTO=false >> "$drop"
    run disabled "Already managed ($pin)" '' 0
    grep -Fxq Environment=KINETIC_MANAGED_AUTO=false "$drop"
    echo Environment=OTHER=true >> "$drop"
    run custom "custom unit or drop-in"
    mv "$root/original-drop" "$drop"
  else
    events=$start
    if [[ $case == late ]]; then events+=$'\nstop managed'; fi
    run "$case" 'activation possible' "$events"
    [[ ! -e $m/ready ]]
  fi
  [[ $(<"$m/activated") == "$pin" && $(sql 'SELECT title FROM task') == changed ]]
  [[ $(stat -c %a "$drop") == 644 && $(stat -c %a "$m") == 700 ]]
  cmp "$drop" - <<UNIT
[Service]
ExecStart=
ExecStart=/usr/bin/flock --nonblock --no-fork $m/instance.lock $bun --no-env-file --no-install $m/bootstrap/src/hub/managed.ts $m
KillMode=control-group
UNIT
  # Reset only the disposable fixture for the next independent failure point.
  rm -rf "$m" "$drop"
  echo active > "$root/status"
  sql "UPDATE task SET title='original'"
done
[[ $(ls "$root/var/backups" | wc -l) == 4 ]]
