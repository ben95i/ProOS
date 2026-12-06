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
case "$CMD" in
  bkp_*)
    RUN_SCRIPT /usr/bin/tank-backup.sh "$CMD" "$RAMDISK"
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

## List ZFS Snapshots
if [ "$CMD" == "pve_listsnaps" ]; then
  echo "Snapshots on ZFS pool (tank/datastore):"
  zfs list -t snapshot tank/datastore | grep -o '^\S*'
  END_ROUTINE
fi

### START LXC/VMs #####################################
if [ "$CMD" == "startcifs" ]; then
  echo "starting legacy CIFS server..."
  lxc-start -n 104
  END_ROUTINE
fi
if [ "$CMD" == "stopcifs" ]; then
  echo "shutting down legacy CIFS server..."
  lxc-stop -n 104
  END_ROUTINE
fi
#######################################################
if [ "$CMD" == "startxana" ]; then
  echo "starting xana..."
  qm start 105
  END_ROUTINE
fi
if [ "$CMD" == "stopxana" ]; then
  echo "shutting down xana..."
  qm stop 105
  END_ROUTINE
fi
#######################################################
if [ "$CMD" == "startunifi" ]; then
  echo "starting unifi..."
  qm start 107
  END_ROUTINE
fi
if [ "$CMD" == "stopunifi" ]; then
  echo "shutting down unifi..."
  qm stop 107
  END_ROUTINE
fi
#######################################################
if [ "$CMD" == "startatalk" ]; then
  echo "starting legacy AppleTalk server..."
  qm start 103
  END_ROUTINE
fi
if [ "$CMD" == "stopatalk" ]; then
  echo "shutting down legacy AppleTalk server..."
  qm stop 103
  END_ROUTINE
fi
#######################################################
if [ "$CMD" == "rebootrouter" ]; then
  echo "rebooting router, may take up to 5-minutes."
  qm reboot 100
  END_ROUTINE
fi
### System Status (sys-check) ########################   
if [ "$CMD" == "syslog" ]; then
  /usr/bin/sys-check
  END_ROUTINE
fi
### end ###

echo "unknown command!"
END_ROUTINE