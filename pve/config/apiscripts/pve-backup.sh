#!/bin/bash
###########################################################
###########################################################
### runs as root ###
## Backs up every Proxmox guest with vzdump and copies each guest's backup
## and live config into its own folder of the ProOS repo. Each guest keeps one version,
## in /var/lib/vz/dump and in its folder: the older ones are deleted once a new backup
## of it has been made and copied.
## Usage: pve-backup.sh pve_vmsbkp <RAM disk path> [qemu|lxc]
## e.g.   pve-backup.sh pve_vmsbkp /mnt/ramdisk        every guest
##        pve-backup.sh pve_vmsbkp /mnt/ramdisk qemu   the VMs alone, numbered among themselves
## Run by tank-backup.sh for the backup wizard's VM backup, once for the VMs and once for
## the LXCs, whose filter reads these lines for each guest (keep their wording):
##   "Backing-up <label> <id> (<n> of <count>)..."
##   "Backed-up <label> <id> (<n> of <count>)."
##   "FAILED: <label> <id> (<n> of <count>): <reason>"
## and vzdump's own "INFO:  45% (...)" progress lines. Exits 1 when any guest failed.

cmd="${1}"
ramDisk="${2}"
## the guest type to back up, qemu or lxc; every guest when not given
guestFilter="${3}"

tankRoot="/mnt/datastore"
tankData="$tankRoot/data"
proosDir="$tankData/Projects/ProOS"

## Every guest, one per line: type|id|label|repo folder|config name|vzdump options.
## The router and UniFi keep their config as vzdump-qemu-<id>.conf, not qemu.conf,
## so login.sh does not take their folders for servers.
guestList=(
  "lxc|101|Files LXC|files|lxc.conf|--exclude-path /mnt --exclude-path /home/ben"
  "lxc|102|Management LXC|mgmt|lxc.conf|--exclude-path /mnt"
  "lxc|104|CIFS LXC|cifs|lxc.conf|--exclude-path /mnt"
  "lxc|106|Automate LXC|automate|lxc.conf|--exclude-path /mnt --exclude-path /var/www/html"
  "lxc|108|Media LXC|media|lxc.conf|--exclude-path /mnt"
  "qemu|100|Router KVM|router|vzdump-qemu-100.conf|--exclude-path /mnt"
  "qemu|103|AppleTalk KVM|appletalk|qemu.conf|--exclude-path /mnt"
  "qemu|105|Xana KVM|xana|qemu.conf|--exclude-path /mnt"
  "qemu|107|Unifi KVM|unifi|vzdump-qemu-107.conf|"
)

## Prints the date and host under the output, then exits with the code given (0 by default).
## Usage: END_ROUTINE [exit code]
function END_ROUTINE() {
  local exitCode="${1:-0}"
  local trailerText
  trailerText=$(date)
  trailerText+=" ("
  trailerText+=$(hostname)
  trailerText+=")"
  echo "$trailerText"
  echo " "
  exit "$exitCode"
}

## Ends the command unless argument 2 named a RAM disk folder.
function REQUIRE_RAMDISK() {
  if [ -z "$ramDisk" ] || [ ! -d "$ramDisk" ]; then
    echo "invalid or missing RAM disk path (argument 2)!"
    echo "aborting before operating on '/'."
    END_ROUTINE 1
  fi
}

## The newest backup archive of a guest in a folder, as its name without extensions, or
## nothing when it has none. A log with no archive (a failed run's) does not count.
## Usage: NEWEST_DUMP <folder> <lxc|qemu> <id>
## e.g.   NEWEST_DUMP /var/lib/vz/dump lxc 101   -> vzdump-lxc-101-2026_12_06-20_13_00
function NEWEST_DUMP() {
  local dumpDir="$1"
  local dumpPrefix="vzdump-$2-$3-"
  local archivePattern='^([0-9]{4}_[0-9]{2}_[0-9]{2}-[0-9]{2}_[0-9]{2}_[0-9]{2})\.(tar|vma)(\.[a-z0-9]+)?$'
  local newestStem=""
  local dumpPath
  local dumpName
  local dumpTail
  local dumpStem
  for dumpPath in "$dumpDir/$dumpPrefix"*; do
    dumpName="${dumpPath##*/}"
    dumpTail="${dumpName#"$dumpPrefix"}"
    if [[ "$dumpTail" =~ $archivePattern ]]; then
      dumpStem="$dumpPrefix${BASH_REMATCH[1]}"
      ## the date and time in the name sort as text
      if [[ "$dumpStem" > "$newestStem" ]]; then
        newestStem="$dumpStem"
      fi
    fi
  done
  echo "$newestStem"
}

## Deletes every backup file of a guest in a folder but those of the version named (its
## archive, log and notes), and any partial copy an interrupted rsync left there
## (".vzdump-<type>-<id>-..."), so the folder keeps one version.
## Usage: PRUNE_DUMPS <folder> <lxc|qemu> <id> <version to keep>
## e.g.   PRUNE_DUMPS "$proosDir/files" lxc 101 vzdump-lxc-101-2026_12_06-20_13_00
function PRUNE_DUMPS() {
  local dumpDir="$1"
  local dumpPrefix="vzdump-$2-$3-"
  local keepStem="$4"
  local dumpPath
  local dumpName
  for dumpPath in "$dumpDir/$dumpPrefix"* "$dumpDir/.$dumpPrefix"*; do
    ## a pattern that matched nothing stays as it is
    if [ ! -e "$dumpPath" ]; then
      continue
    fi
    dumpName="${dumpPath##*/}"
    if [[ "$dumpName" == "$keepStem".* ]]; then
      continue
    fi
    echo "Deleting older backup file $dumpName..."
    rm -f "$dumpPath"
  done
}

## Backs up one guest with vzdump, which keeps only this new backup in /var/lib/vz/dump
## (keep-last=1, pruned once the backup succeeds), then copies its live config and the new
## backup into its own folder of this repo and deletes the older backups there. Answers 1,
## after its FAILED line, when vzdump fails, leaves no backup or the copy fails; nothing
## older is deleted then.
## Usage: BACKUP_GUEST <lxc|qemu> <id> <label> <folder> <config name> <n> <count> [vzdump options...]
## e.g.   BACKUP_GUEST lxc 101 "Files LXC" files lxc.conf 1 9 --exclude-path /mnt
##        writes files/lxc.conf and files/vzdump-lxc-101-<date>.{tar.zst,log}
function BACKUP_GUEST() {
  local guestType="$1"
  local guestId="$2"
  local guestLabel="$3"
  local guestDir="$proosDir/$4"
  local configName="$5"
  local guestIndex="$6"
  local guestCount="$7"
  shift 7
  local guestTitle="$guestLabel $guestId ($guestIndex of $guestCount)"
  local configSource="/etc/pve/qemu-server/$guestId.conf"
  local vzdumpCode
  local newDump
  if [ "$guestType" == "lxc" ]; then
    configSource="/etc/pve/lxc/$guestId.conf"
  fi
  echo " "
  echo "Backing-up $guestTitle..."
  vzdump "$guestId" --mode snapshot --compress zstd --node pve --storage local \
    --remove 1 --prune-backups keep-last=1 "$@"
  vzdumpCode=$?
  if [ $vzdumpCode -ne 0 ]; then
    echo "FAILED: $guestTitle: vzdump exit $vzdumpCode"
    return 1
  fi
  ## Folder for a guest with no host folder of its own (router, unifi)
  if [ ! -d "$guestDir" ]; then
    mkdir -p "$guestDir"
    chown tank:shared "$guestDir"
  fi
  cp "$configSource" "$guestDir/$configName"
  chown tank:shared "$guestDir/$configName"
  newDump=$(NEWEST_DUMP /var/lib/vz/dump "$guestType" "$guestId")
  if [ -z "$newDump" ]; then
    echo "FAILED: $guestTitle: no backup found in /var/lib/vz/dump"
    return 1
  fi
  echo "Copying $guestLabel $guestId backup to $guestDir..."
  if ! rsync -a /var/lib/vz/dump/"$newDump".* "$guestDir/"; then
    echo "FAILED: $guestTitle: copying the backup to $guestDir failed"
    return 1
  fi
  chown tank:shared "$guestDir/$newDump".*
  PRUNE_DUMPS "$guestDir" "$guestType" "$guestId" "$newDump"
  echo "Backed-up $guestTitle."
}

###### Server VM Backup Script ######################
if [ "$cmd" == "pve_vmsbkp" ]; then
  REQUIRE_RAMDISK
  if [ -n "$guestFilter" ] && [ "$guestFilter" != "qemu" ] && [ "$guestFilter" != "lxc" ]; then
    echo "unknown guest type '$guestFilter' (qemu or lxc)!"
    END_ROUTINE 1
  fi
  ## the guests of that type, in guestList's order
  selectedGuests=()
  for guestEntry in "${guestList[@]}"; do
    if [ -z "$guestFilter" ] || [ "${guestEntry%%|*}" == "$guestFilter" ]; then
      selectedGuests+=( "$guestEntry" )
    fi
  done
  ### Lock file in the RAM disk's locks/ -- atomic create via noclobber
  jobLockPath="$ramDisk/locks/pvebackup.txt"
  if ! ( set -o noclobber; : > "$jobLockPath" ) 2>/dev/null; then
    echo "PVE backup already running!"
    echo "delete '$jobLockPath' to remove lock if program aborted."
    END_ROUTINE 1
  fi
  trap "rm -f '$jobLockPath'" EXIT
  trap 'exit 143' TERM INT
  guestCount=${#selectedGuests[@]}
  guestIndex=0
  failedGuests=0
  for guestEntry in "${selectedGuests[@]}"; do
    guestIndex=$(( guestIndex + 1 ))
    IFS='|' read -r guestType guestId guestLabel guestFolder configName vzdumpOptions <<< "$guestEntry"
    ## vzdumpOptions split into words on purpose: "--exclude-path /mnt" is two
    if ! BACKUP_GUEST "$guestType" "$guestId" "$guestLabel" "$guestFolder" "$configName" \
      "$guestIndex" "$guestCount" $vzdumpOptions; then
      failedGuests=$(( failedGuests + 1 ))
    fi
  done
  echo " "
  rm -f "$jobLockPath"
  if [ $failedGuests -gt 0 ]; then
    echo "Backup finished, $failedGuests of $guestCount guest(s) failed."
    END_ROUTINE 1
  fi
  echo "Backup Complete."
  END_ROUTINE 0
fi

### end ###

echo "unknown command!"
END_ROUTINE 1
