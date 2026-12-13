#!/bin/bash
###########################################################
###########################################################
### runs as root ###
## The website's UPS window: writes what apcupsd reports about the APC UPS (the
## readings sys-check used to print under UPS Battery) into one status file. Read only: it runs
## apcaccess, which asks the running apcupsd over its network information server, and
## writes only into the RAM disk, which must be a tmpfs.
##
## Usage: ups-status.sh <command> <RAM disk path>
##   ups_status             rewrites <RAM disk>/upsstatus.save.txt, printing nothing
## e.g.   ups-status.sh ups_status /mnt/ramdisk
## Run by apicmds.sh, which file-monitor runs with its output appended to
## upslog.save.txt (only errors are printed).
##
## RAM disk files:
##   upsstatus.save.txt    the status, fields split by "|", one row per line:
##     UPDATED|<epoch ms>
##     ERROR|<reason>
##       only when apcaccess gave no reading (apcupsd stopped, the UPS's cable out);
##       no FIELD row follows
##     FIELD|<name>|<value>
##       one per line apcaccess prints, in its order, as it prints them:
##       FIELD|LINEV|120.9 Volts, FIELD|STATUS|ONLINE, FIELD|END APC|2026-12-12 20:35:21 -0500
##   upsstatus.lock         held while ups_status writes, so the status is written one
##                          at a time and never replaced by an older one

cmd="${1}"
ramDisk="${2}"

## apcupsd's reader, and the seconds it may take
apcaccessPath="/sbin/apcaccess"
apcaccessSeconds=10
## seconds ups_status waits for another ups_status to finish writing
statusLockSeconds=15

## RAM disk files
statusPath="$ramDisk/upsstatus.save.txt"
statusLockPath="$ramDisk/upsstatus.lock"

## Prints the date and host, then exits.
function END_ROUTINE() {
  local trailerText
  trailerText=$(date)
  trailerText+=" ("
  trailerText+=$(hostname)
  trailerText+=")"
  echo "$trailerText"
  echo " "
  exit
}

## Ends the command unless argument 2 named a RAM disk folder on a tmpfs, so nothing
## this script writes ever reaches a drive.
function REQUIRE_RAMDISK() {
  local ramDiskType
  if [ -z "$ramDisk" ] || [ ! -d "$ramDisk" ]; then
    echo "invalid or missing RAM disk path (argument 2)!"
    echo "aborting before operating on '/'."
    exit 1
  fi
  ramDiskType=$(stat -f -c %T "$ramDisk" 2>/dev/null)
  if [ "$ramDiskType" != "tmpfs" ]; then
    echo "RAM disk path '$ramDisk' is not on a tmpfs ($ramDiskType)!"
    echo "aborting before writing to a drive."
    exit 1
  fi
}

## Prints the time now in epoch milliseconds, the API's own clock (the automate LXC
## shares the host's), so the API can tell the status it asked for from an older one.
function EPOCH_MS() {
  date +%s%3N
}

## Prints apcaccess' lines as FIELD rows, a "|" in a value made a space, or an ERROR row
## when it gave none: "LINEV    : 120.9 Volts" -> FIELD|LINEV|120.9 Volts
function UPS_ROWS() {
  local apcText
  local apcExit
  local fieldRows
  local errorText
  if [ ! -x "$apcaccessPath" ]; then
    echo "ERROR|apcaccess is not installed"
    return
  fi
  apcText=$(timeout "$apcaccessSeconds" "$apcaccessPath" status 2>&1)
  apcExit=$?
  fieldRows=$(sed -nE 's/^([A-Z0-9][A-Z0-9 ]*[A-Z0-9]) *: ?(.*)$/\1\t\2/p' <<< "$apcText" \
    | sed -E 's/[[:space:]]+$//' | tr '|' ' ' | tr '\t' '|' | sed 's/^/FIELD|/')
  if [ "$apcExit" -eq 0 ] && [ -n "$fieldRows" ]; then
    echo "$fieldRows"
    return
  fi
  errorText=$(head -n 1 <<< "$apcText" | tr '|' ' ')
  if [ "$apcExit" -eq 124 ]; then
    errorText="apcaccess did not answer within $apcaccessSeconds s"
  fi
  if [ -z "$errorText" ]; then
    errorText="apcaccess gave no reading (exit $apcExit)"
  fi
  echo "ERROR|$errorText"
}

## Rewrites upsstatus.save.txt (see the top). One ups_status writes at a time
## (upsstatus.lock), and its UPDATED is taken once it holds the lock, before apcaccess
## runs, so a newer status is never replaced by an older one and a status UPDATED at or
## after a time was read after it. Without the lock within statusLockSeconds it writes
## nothing.
function WRITE_STATUS() {
  local tempPath="$ramDisk/upsstatus.$$.tmp"
  local statusLockFd
  local updatedMs
  exec {statusLockFd}>"$statusLockPath"
  if ! flock -w "$statusLockSeconds" "$statusLockFd"; then
    echo "$(date '+%F %T') ups_status: another status is still being written" >&2
    return 1
  fi
  updatedMs=$(EPOCH_MS)
  {
    echo "UPDATED|$updatedMs"
    UPS_ROWS
  } > "$tempPath"
  chmod 0644 "$tempPath"
  mv -f "$tempPath" "$statusPath"
  exec {statusLockFd}>&-
}

REQUIRE_RAMDISK

## Status: apcupsd's readings, printing nothing
if [ "$cmd" == "ups_status" ]; then
  WRITE_STATUS
  exit 0
fi

### end ###

echo "unknown command '$cmd'!"
END_ROUTINE
