#!/bin/bash
###########################################################
###########################################################
### runs as root ###

CMD="${1}"
RAMDISK="${2}"

TANK_ROOT="/mnt/datastore"
FUSE_MNTS="/mnt/fusemnts"

function END_ROUTINE() {
  TRAILER=$(date)
  TRAILER+=" ("
  TRAILER+=$(hostname)
  TRAILER+=")"
  echo "$TRAILER"
  echo " "
  exit
}

function REQUIRE_RAMDISK() {
  if [ -z "$RAMDISK" ] || [ ! -d "$RAMDISK" ]; then
    echo "invalid or missing RAM disk path (argument 2)!"
    echo "aborting before operating on '/'."
    END_ROUTINE
  fi
}

function PATHMOUNTED() { 
  findmnt --mountpoint "$1" >/dev/null 2>&1
}

## The Archive's attach and detach print event lines, which the website's Server
## window draws in its loading gauge (shared/html/server.js), each field split by |:
##   @STEP|<state>|<n>|<count>|<detail>   step n of count begins
##   @RESULT|<state>|<detail>             the last event: how it ended
## Step states: checking, detaching, unlocking, shredding, verifying.
## Result states: attached, detached, notattached, wrongpass, busy, failed.
## e.g. @STEP|unlocking|3|5|Unlocking the Archive with gocryptfs
##      @RESULT|attached|2,481 items in /mnt/fusemnts/Archive
archiveName="Archive"
archivePath="$FUSE_MNTS/$archiveName"
archiveSource="$TANK_ROOT/.regions/$archiveName"
attachStepCount=5
detachStepCount=3
## the Archive's password, written by the website (store/ holds the RAM disk's data
## files), and gocryptfs's message while it unlocks (tmp/ its temporary files)
archivePasswordFile="$RAMDISK/store/fusearch.txt"
archiveErrorFile="$RAMDISK/tmp/archive-attach.txt"

## Prints one step event.   Usage: ARCHIVE_STEP <state> <n> <count> <detail>
function ARCHIVE_STEP() {
  echo "@STEP|$1|$2|$3|$4"
}

## Prints the result event.   Usage: ARCHIVE_RESULT <state> <detail>
function ARCHIVE_RESULT() {
  echo "@RESULT|$1|$2"
}

## A command's message as one line for an event: its lines joined by spaces,
## with no | in it.   Usage: EVENT_TEXT <text>   e.g. EVENT_TEXT "$output"
function EVENT_TEXT() {
  local eventText="$1"
  eventText="${eventText//$'\n'/ }"
  eventText="${eventText//|//}"
  echo "$eventText"
}

## Shreds the Archive's password file, if it is there.
function SHRED_ARCHIVE_PASSWORD() {
  if [ -e "$archivePasswordFile" ]; then
    shred -n 2 -z -u "$archivePasswordFile" 2>/dev/null || rm -f "$archivePasswordFile"
  fi
}

## Unmounts the Archive; prints fusermount's message when it cannot (in use).
function UNMOUNT_ARCHIVE() {
  fusermount -u "$archivePath" 2>&1
}

## Archive > Attach: checks the encrypted folder and the password, detaches an
## earlier mount, unlocks with gocryptfs, shreds the password whatever happened,
## then checks the mount and counts what it holds.
function ATTACH_ARCHIVE() {
  local passwordFile="$archivePasswordFile"
  local errorFile="$archiveErrorFile"
  local unmountText
  local mountCode
  local mountText
  local itemCount
  ARCHIVE_STEP checking 1 "$attachStepCount" "Checking the encrypted folder and password"
  if [ ! -e "$passwordFile" ]; then
    ARCHIVE_RESULT failed "The password did not reach the server"
    return 1
  fi
  if [ ! -e "$archiveSource/gocryptfs.conf" ]; then
    SHRED_ARCHIVE_PASSWORD
    ARCHIVE_RESULT failed "No encrypted folder at $archiveSource"
    return 1
  fi
  ARCHIVE_STEP detaching 2 "$attachStepCount" "Detaching an earlier mount"
  if PATHMOUNTED "$archivePath"; then
    if ! unmountText=$(UNMOUNT_ARCHIVE); then
      SHRED_ARCHIVE_PASSWORD
      ARCHIVE_RESULT busy "Attached and in use: $(EVENT_TEXT "$unmountText")"
      return 1
    fi
  fi
  ARCHIVE_STEP unlocking 3 "$attachStepCount" "Unlocking the Archive with gocryptfs"
  mkdir -p "$archivePath"
  ## into a file, not a pipe: the mount stays behind holding its output
  gocryptfs -quiet -allow_other "$archiveSource" "$archivePath" -passfile "$passwordFile" > "$errorFile" 2>&1
  mountCode=$?
  mountText=$(head -n 3 "$errorFile")
  rm -f "$errorFile"
  ARCHIVE_STEP shredding 4 "$attachStepCount" "Shredding the password"
  SHRED_ARCHIVE_PASSWORD
  ## gocryptfs exits 12 for a wrong password
  if [ "$mountCode" -eq 12 ]; then
    ARCHIVE_RESULT wrongpass "The password is wrong"
    return "$mountCode"
  fi
  if [ "$mountCode" -ne 0 ]; then
    ARCHIVE_RESULT failed "gocryptfs exit $mountCode: $(EVENT_TEXT "$mountText")"
    return "$mountCode"
  fi
  ARCHIVE_STEP verifying 5 "$attachStepCount" "Checking the mount"
  if ! PATHMOUNTED "$archivePath"; then
    ARCHIVE_RESULT failed "gocryptfs answered, but $archivePath is not mounted"
    return 1
  fi
  itemCount=$(find "$archivePath" -mindepth 1 -maxdepth 1 | wc -l)
  ARCHIVE_RESULT attached "$itemCount items in $archivePath, shared as Archive"
}

## Archive > Detach: checks it is attached, unmounts it, then checks it is gone.
function DETACH_ARCHIVE() {
  local unmountText
  ARCHIVE_STEP checking 1 "$detachStepCount" "Checking whether the Archive is attached"
  if ! PATHMOUNTED "$archivePath"; then
    ARCHIVE_RESULT notattached "The Archive was not attached"
    return 0
  fi
  ARCHIVE_STEP detaching 2 "$detachStepCount" "Unmounting $archivePath"
  if ! unmountText=$(UNMOUNT_ARCHIVE); then
    ARCHIVE_RESULT busy "In use, still attached: $(EVENT_TEXT "$unmountText")"
    return 1
  fi
  ARCHIVE_STEP verifying 3 "$detachStepCount" "Checking the mount is gone"
  if PATHMOUNTED "$archivePath"; then
    ARCHIVE_RESULT failed "$archivePath is still mounted"
    return 1
  fi
  ARCHIVE_RESULT detached "The Archive is locked and detached"
}

## Hands the command over to one of the host's own scripts, which prints
## its own lines. exec keeps this process, so file-monitor still sees one job.
## Usage: RUN_SCRIPT <script path> [arguments...]
## e.g.   RUN_SCRIPT /usr/bin/tank-backup.sh "$CMD" "$RAMDISK"
function RUN_SCRIPT() {
  local scriptPath="$1"
  shift
  if [ ! -x "$scriptPath" ]; then
    echo "'$scriptPath' not installed!"
    END_ROUTINE
  fi
  exec "$scriptPath" "$@"
}

## Backup wizard jobs (tank-backup.sh): every bkp_* command. file-monitor appends
## their output to store/bkplog.txt (its outputRoutes).
## VMs window (vm-control.sh): every vm_* command, the guests' status and their start,
## shutdown, reboot and stop. file-monitor sends their output to the journal
## (journalctl -t vm-control).
## Disks window (disk-status.sh): every disks_* command, the pools', drives' and
## snapshots' status. file-monitor sends their output to the journal (-t disk-status).
## UPS window (ups-status.sh): every ups_* command, the APC UPS's readings.
## file-monitor sends their output to the journal (-t ups-status).
## Status window (pve-status.sh): every pve_* command, the host's state.
## file-monitor sends their output to the journal (-t pve-status).
case "$CMD" in
  bkp_*)
    RUN_SCRIPT /usr/bin/tank-backup.sh "$CMD" "$RAMDISK"
    ;;
  vm_*)
    RUN_SCRIPT /usr/bin/vm-control.sh "$CMD" "$RAMDISK"
    ;;
  disks_*)
    RUN_SCRIPT /usr/bin/disk-status.sh "$CMD" "$RAMDISK"
    ;;
  ups_*)
    RUN_SCRIPT /usr/bin/ups-status.sh "$CMD" "$RAMDISK"
    ;;
  pve_*)
    RUN_SCRIPT /usr/bin/pve-status.sh "$CMD" "$RAMDISK"
    ;;
esac

## Archive (gocryptfs, shared by the files LXC as Archive)
if [ "$CMD" == "mnt_arch_region" ]; then
  REQUIRE_RAMDISK
  ATTACH_ARCHIVE
  END_ROUTINE
fi
if [ "$CMD" == "unmnt_arch_region" ]; then
  REQUIRE_RAMDISK
  DETACH_ARCHIVE
  END_ROUTINE
fi
### end ###

echo "unknown command!"
END_ROUTINE