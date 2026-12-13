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

function UMNT_FUSEFS () {
  VOLNME="$1"
  FUSEPTH="$FUSE_MNTS/$VOLNME"
  if PATHMOUNTED "$FUSEPTH"
  then
    UNCAPSTR="${VOLNME,,}"
    echo "detaching $UNCAPSTR..."
    fusermount -u "$FUSEPTH"
  else 
    echo "FUSE volume not attached."
  fi
}

function MNT_FUSEFS () {
  VOLNME="$1"
  FUSEPWD="$RAMDISK/fusearch.save.txt"
  UMNT_FUSEFS "$VOLNME"
  UNCAPSTR="${VOLNME,,}"
  echo "attaching $UNCAPSTR..."
  if [ ! -e "$FUSEPWD" ]; then
    echo "password file not found!"
    return 1
  fi
  FUSEPTH="$FUSE_MNTS/$VOLNME"
  mkdir -p "$FUSEPTH"
  gocryptfs -quiet -allow_other "$TANK_ROOT/.regions/$VOLNME" "$FUSEPTH" -passfile "$FUSEPWD"
  local _FUSERC=$?
  shred -n 2 -z -u "$FUSEPWD" 2>/dev/null || rm -f "$FUSEPWD"
  if [ $_FUSERC -ne 0 ]; then
    echo "failed to attach $UNCAPSTR (gocryptfs exit $_FUSERC)."
    return $_FUSERC
  fi
  echo "attached $UNCAPSTR."
}

## Hands the command over to one of the host's own scripts, which prints its
## own trailer. exec keeps this process, so file-monitor still sees one job.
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
## their output to bkplog.save.txt (its outputRoutes).
## VMs window (vm-control.sh): every vm_* command, the guests' status and their start,
## shutdown, reboot and stop. file-monitor appends their output to vmlog.save.txt.
## Disks window (disk-status.sh): every disks_* command, the pools', drives' and
## snapshots' status. file-monitor appends their output to disklog.save.txt.
## UPS window (ups-status.sh): every ups_* command, the APC UPS's readings.
## file-monitor appends their output to upslog.save.txt.
## Status window (pve-status.sh): every pve_* command, the host's state.
## file-monitor appends their output to pvelog.save.txt.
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
  MNT_FUSEFS "Archive"
  END_ROUTINE
fi
if [ "$CMD" == "unmnt_arch_region" ]; then
  UMNT_FUSEFS "Archive"
  END_ROUTINE
fi
### end ###

echo "unknown command!"
END_ROUTINE