#!/bin/bash
###########################################################
###########################################################
### runs as root ###
## The website's Disks window: writes the host's pools, their disks, the datasets, the
## ext4 file systems, each drive's SMART data and the datastore's ZFS snapshots into one
## status file, the same things sys-check prints under ZFS Pools, Drive Usage and Drive
## Status. The drives are the ones listed in drivesList, read with smartctl's JSON
## output, every drive at once; a drive in standby is left asleep (-n standby).
##
## Read only: it changes nothing on any drive or pool. smartctl is given only its read
## options (-i -H -A and the selftest, error and ssd logs: no -s, -t, -X, -o, -S or
## --set), only for a path under /dev/ that is a block device; zpool and zfs only
## list and status; df, lsblk and readlink only read. Everything it writes, its
## temporary files included, goes into the RAM disk, which must be a tmpfs, so not even
## the boot pool is written.
##
## Usage: disk-status.sh <command> <RAM disk path>
##   disks_status           rewrites <RAM disk>/diskstatus.save.txt, printing nothing
## e.g.   disk-status.sh disks_status /mnt/ramdisk
## Run by apicmds.sh, which file-monitor runs with its output appended to
## disklog.save.txt (only errors are printed).
##
## RAM disk files:
##   diskstatus.save.txt   the status, fields split by "|", one row per line:
##     UPDATED|<epoch ms>
##     POOL|<pool>|<health>|<size>|<allocated>|<free>|<fragmentation %>|<capacity %>|
##          <scan kind>|<scan state>|<scan time s>|<scan errors>|<scan percent>|<errors>
##       sizes in bytes; scan kind scrub, resilver or none; scan state finished,
##       running, paused, canceled or none; scan time when it ended, or began while it
##       runs or is paused (epoch s); scan errors the errors it found; scan percent how
##       far a running one is; errors zpool status' errors line ("No known data errors")
##     DEVICE|<pool>|<depth>|<name>|<state>|<read>|<write>|<checksum>|<note>|<disk>
##       one per line of the pool's config, in its order: depth 1 a vdev (mirror-0), a
##       disk standing alone or a group (logs, cache, spares), 2 a disk in a vdev or
##       group, 3 a disk in a vdev in a group; name a device's full path; note what
##       zpool status adds after the counts (resilvering, was /dev/sda1); disk the whole
##       disk's kernel name (sda), empty for a vdev or group
##     DATASET|<name>|<type>|<used>|<available>|<referenced>|<used by snapshots>|
##             <mountpoint>|<compression ratio>
##       every file system and volume of every pool, sizes in bytes
##     FS|<mountpoint>|<source>|<type>|<size>|<used>|<available>|<disk>
##       each mounted file system of the fsTypes types, sizes in bytes
##     DISK|<key>|<disk>|<power>|<serial>|<model>|<firmware>|<capacity>|<rotation>|
##          <smart>|<temperature>|<power-on hours>|<power cycles>|<reallocated>|
##          <pending>|<uncorrectable>|<crc errors>|<load cycles>|<wear used %>|
##          <error log count>|<test type>|<test passed>|<test hours>|<test status>
##       one per drive in drivesList: key its by-id name, disk its kernel name; power
##       active, standby (asleep, so nothing else read) or missing (no answer);
##       capacity in bytes; rotation in rpm, 0 for an SSD; smart PASSED, FAILED or -;
##       the counts are the raw values of attributes 5, 197, 198, 199 and 193; wear used
##       the SSD's Percentage Used Endurance Indicator; the test fields are the newest
##       self-test's, its passed 1 or 0, its hours the power-on hours it ran at; a value
##       the drive does not report is empty
##     ATTR|<key>|<id>|<name>|<value>|<worst>|<threshold>|<raw>|<when failed>
##       each SMART attribute of each drive, its key the DISK row's; when failed empty,
##       now or past
##     SNAPSET|<dataset>
##     SNAPKEEP|<label>|<keep>
##       how many snapshots zfs-auto-snapshot keeps of a label, from its cron files
##     SNAP|<name>|<created s>|<used>|<referenced>
##       each snapshot of the SNAPSET dataset, oldest first, its name after the @
##   diskstatus.lock        held while disks_status writes, so the status is written
##                          one at a time and never replaced by an older one

cmd="${1}"
ramDisk="${2}"

## the drives read with smartctl, one /dev/disk/by-id path per line (sys-check's)
drivesList="/usr/lib/drives.txt"
## the dataset whose snapshots are listed
snapshotDataset="tank/datastore"
## zfs-auto-snapshot's cron files, read for each label's --keep
snapshotCronFiles=(
  "/etc/cron.d/zfs-auto-snapshot"
  "/etc/cron.hourly/zfs-auto-snapshot"
  "/etc/cron.daily/zfs-auto-snapshot"
  "/etc/cron.weekly/zfs-auto-snapshot"
  "/etc/cron.monthly/zfs-auto-snapshot"
)
## the file system types listed besides ZFS, as sys-check's df
fsTypes="ext4"
## seconds one drive's smartctl read may take
smartSeconds=20
## seconds disks_status waits for another disks_status to finish writing
statusLockSeconds=45

## RAM disk files
statusPath="$ramDisk/diskstatus.save.txt"
statusLockPath="$ramDisk/diskstatus.lock"
## the start of a temporary folder's name, which ends in .tmp so file-monitor ignores it
tempDirPrefix="$ramDisk/disks"

## The jq filter turning one drive's smartctl JSON into its DISK row's fields after
## <disk>, as listed at the top.
smartFilter='
  def field(value): if value == null then "" else (value | tostring) end;
  def rawOf(attributeId): [.ata_smart_attributes.table[]? | select(.id == attributeId) | .raw.value][0];
  def wearUsed: [.ata_device_statistics.pages[]?.table[]?
      | select(.name == "Percentage Used Endurance Indicator") | .value][0]
    // .nvme_smart_health_information_log.percentage_used;
  def newestTest: .ata_smart_self_test_log.standard.table[0];
  def power:
    if ([.smartctl.messages[]?.string] | any(test("STANDBY"))) then "standby"
    elif (.serial_number != null or .model_name != null) then "active"
    else "missing" end;
  def smart:
    if .smart_status.passed == true then "PASSED"
    elif .smart_status.passed == false then "FAILED"
    else "-" end;
  def testPassed:
    if newestTest.status.passed == true then "1"
    elif newestTest.status.passed == false then "0"
    else "" end;
  [ power, field(.serial_number), field(.model_name), field(.firmware_version),
    field(.user_capacity.bytes), field(.rotation_rate), smart,
    field(.temperature.current), field(.power_on_time.hours), field(.power_cycle_count),
    field(rawOf(5)), field(rawOf(197)), field(rawOf(198)), field(rawOf(199)),
    field(rawOf(193)), field(wearUsed),
    field(.ata_smart_error_log.summary.count // .ata_smart_error_log.extended.count),
    field(newestTest.type.string), testPassed, field(newestTest.lifetime_hours),
    field(newestTest.status.string) ]
  | map(gsub("[|\n]"; " ")) | join("|")'

## The jq filter turning one drive's smartctl JSON into its attributes, one
## "<id>|<name>|<value>|<worst>|<threshold>|<raw>|<when failed>" line each.
attributesFilter='
  .ata_smart_attributes.table[]?
  | [.id, .name, .value, .worst, .thresh, .raw.string, (.when_failed // "")]
  | map(if . == null then "" else tostring end | gsub("[|\n]"; " ")) | join("|")'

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

## Makes a temporary folder in the RAM disk and prints its path, or prints nothing
## when it could not be made: MAKE_TEMP_DIR -> /mnt/ramdisk/disks.Xa81Qz.tmp
## Its name ends in .tmp, which file-monitor ignores.
function MAKE_TEMP_DIR() {
  local tempDir
  tempDir=$(mktemp -d --suffix=.tmp "$tempDirPrefix.XXXXXX" 2>/dev/null)
  if [ -n "$tempDir" ] && [ -d "$tempDir" ]; then
    echo "$tempDir"
  fi
}

## Prints the time now in epoch milliseconds, the API's own clock (the automate LXC
## shares the host's), so the API can tell the status it asked for from an older one.
function EPOCH_MS() {
  date +%s%3N
}

## Prints the kernel name of the whole disk holding a device path, or nothing when the
## path is not a block device: DISK_NAME /dev/disk/by-id/ata-WDC_..._WD-WX32D52LE3EX-part1
## -> sdb
function DISK_NAME() {
  local devicePath
  local parentName
  devicePath=$(readlink -f "$1" 2>/dev/null)
  if [ -z "$devicePath" ] || [ ! -b "$devicePath" ]; then
    return
  fi
  parentName=$(lsblk -ndo PKNAME "$devicePath" 2>/dev/null | head -n 1)
  if [ -n "$parentName" ]; then
    echo "$parentName"
  else
    basename "$devicePath"
  fi
}

## Pools ##

## Prints a pool's last scan from its zpool status text, as
## "<kind>|<state>|<time s>|<errors>|<percent>" (see POOL at the top):
## "scan: scrub repaired 0B in 05:12:33 with 0 errors on Sun Nov  8 14:42:34 2026"
## -> scrub|finished|1762630954|0|
## Usage: SCAN_FIELDS <zpool status text>
function SCAN_FIELDS() {
  local statusText="$1"
  local scanLine
  local scanKind="none"
  local scanState="none"
  local scanTimeText=""
  local scanTime=""
  local scanErrors=""
  local scanPercent=""
  local sincePattern='(in progress|paused) since (.*)$'
  local canceledPattern='canceled on (.*)$'
  local finishedPattern='with ([0-9]+) errors on (.*)$'
  scanLine=$(sed -n 's/^ *scan: *//p' <<< "$statusText" | head -n 1)
  case "$scanLine" in
    *scrub*) scanKind="scrub" ;;
    *resilver*) scanKind="resilver" ;;
  esac
  if [[ "$scanLine" =~ $sincePattern ]]; then
    scanState="running"
    if [ "${BASH_REMATCH[1]}" == "paused" ]; then
      scanState="paused"
    fi
    scanTimeText="${BASH_REMATCH[2]}"
    scanPercent=$(grep -o '[0-9.]*% done' <<< "$statusText" | head -n 1 | sed 's/% done//')
  elif [[ "$scanLine" =~ $canceledPattern ]]; then
    scanState="canceled"
    scanTimeText="${BASH_REMATCH[1]}"
  elif [[ "$scanLine" =~ $finishedPattern ]]; then
    scanState="finished"
    scanErrors="${BASH_REMATCH[1]}"
    scanTimeText="${BASH_REMATCH[2]}"
  fi
  if [ -n "$scanTimeText" ]; then
    scanTime=$(date -d "$scanTimeText" +%s 2>/dev/null)
  fi
  printf '%s|%s|%s|%s|%s\n' "$scanKind" "$scanState" "$scanTime" "$scanErrors" "$scanPercent"
}

## Prints a pool's config from its zpool status text, one
## "<depth>|<name>|<state>|<read>|<write>|<checksum>|<note>" line per device under the
## pool's own line (see DEVICE at the top). A group's line (logs, cache, spares) stands
## level with the pool's in zpool status, so it and the devices under it are put one
## level deeper. Usage: CONFIG_LINES <zpool status text>
function CONFIG_LINES() {
  awk '
    /^\tNAME +STATE/ { inConfig = 1; poolSeen = 0; groupDepth = 0; next }
    inConfig && (/^[[:space:]]*$/ || /^errors:/) { inConfig = 0 }
    inConfig && /^\t/ {
      configLine = substr($0, 2)
      leadingSpaces = match(configLine, /[^ ]/) - 1
      depth = int(leadingSpaces / 2)
      $0 = configLine
      if (depth == 0 && poolSeen == 0) {
        poolSeen = 1
        next
      }
      if (depth == 0) {
        groupDepth = 1
        depth = 0
      }
      note = ""
      for (fieldIndex = 6; fieldIndex <= NF; fieldIndex++) {
        note = note (note == "" ? "" : " ") $fieldIndex
      }
      gsub(/\|/, " ", note)
      printf "%d|%s|%s|%s|%s|%s|%s\n", depth + groupDepth, $1, $2, $3, $4, $5, note
    }' <<< "$1"
}

## Prints every pool's POOL row and its DEVICE rows (see the top).
function POOL_ROWS() {
  local poolName poolHealth poolSize poolAlloc poolFree poolFrag poolCap
  local statusText
  local scanFields
  local errorsText
  local deviceDepth deviceName deviceState deviceRead deviceWrite deviceCksum deviceNote
  local deviceDisk
  while IFS=$'\t' read -r poolName poolHealth poolSize poolAlloc poolFree poolFrag poolCap; do
    if [ -z "$poolName" ]; then
      continue
    fi
    statusText=$(zpool status -P "$poolName" 2>/dev/null)
    scanFields=$(SCAN_FIELDS "$statusText")
    errorsText=$(sed -n 's/^errors: *//p' <<< "$statusText" | head -n 1 | tr '|' ' ')
    echo "POOL|$poolName|$poolHealth|$poolSize|$poolAlloc|$poolFree|${poolFrag%\%}|${poolCap%\%}|$scanFields|$errorsText"
    while IFS='|' read -r deviceDepth deviceName deviceState deviceRead deviceWrite deviceCksum deviceNote; do
      if [ -z "$deviceName" ]; then
        continue
      fi
      deviceDisk=""
      if [[ "$deviceName" == /dev/* ]]; then
        deviceDisk=$(DISK_NAME "$deviceName")
      fi
      echo "DEVICE|$poolName|$deviceDepth|$deviceName|$deviceState|$deviceRead|$deviceWrite|$deviceCksum|$deviceNote|$deviceDisk"
    done <<< "$(CONFIG_LINES "$statusText")"
  done <<< "$(zpool list -Hp -o name,health,size,allocated,free,fragmentation,capacity 2>/dev/null)"
}

## Prints a DATASET row for every file system and volume of every pool (see the top).
function DATASET_ROWS() {
  zfs list -Hp -t filesystem,volume \
    -o name,type,used,avail,refer,usedbysnapshots,mountpoint,compressratio 2>/dev/null \
    | tr '|' ' ' | tr '\t' '|' | sed 's/^/DATASET|/'
}

## Prints an FS row for each mounted file system of the fsTypes types (see the top).
function FS_ROWS() {
  local fsSource fsType fsSize fsUsed fsAvail fsMount
  local typeOption="--type=${fsTypes// / --type=}"
  # shellcheck disable=SC2086
  df -B1 --output=source,fstype,size,used,avail,target $typeOption 2>/dev/null | tail -n +2 \
    | while read -r fsSource fsType fsSize fsUsed fsAvail fsMount; do
      if [ -z "$fsMount" ]; then
        continue
      fi
      echo "FS|${fsMount//|/ }|$fsSource|$fsType|$fsSize|$fsUsed|$fsAvail|$(DISK_NAME "$fsSource")"
    done
}

## Drives ##

## Reads every drive in drivesList with smartctl at once, then prints each one's DISK row
## and its ATTR rows (see the top), in the list's order.
function DISK_ROWS() {
  local smartDir
  local drivePath
  local driveIndex=0
  local driveKey
  local driveDisk
  local smartFile
  local smartFields
  local attributeLine
  local drivePaths=()
  if [ ! -r "$drivesList" ]; then
    echo "drive list '$drivesList' not found!" >&2
    return
  fi
  while IFS= read -r drivePath; do
    drivePath="${drivePath%%#*}"
    drivePath="${drivePath//[[:space:]]/}"
    if [ -n "$drivePath" ]; then
      drivePaths+=("$drivePath")
    fi
  done < "$drivesList"
  smartDir=$(MAKE_TEMP_DIR)
  if [ -z "$smartDir" ]; then
    echo "$(date '+%F %T') disks_status: no temporary folder for the drives' reads" >&2
    return
  fi
  for drivePath in "${drivePaths[@]}"; do
    ## only a block device under /dev/ is read; anything else is listed as missing
    if [[ "$drivePath" == /dev/* ]] && [ -b "$drivePath" ]; then
      timeout "$smartSeconds" smartctl --json -n standby -i -H -A -l selftest -l error -l ssd \
        "$drivePath" > "$smartDir/$driveIndex.json" 2>/dev/null &
    fi
    driveIndex=$(( driveIndex + 1 ))
  done
  wait
  driveIndex=0
  for drivePath in "${drivePaths[@]}"; do
    driveKey=$(basename -- "$drivePath")
    driveDisk=$(DISK_NAME "$drivePath")
    smartFile="$smartDir/$driveIndex.json"
    driveIndex=$(( driveIndex + 1 ))
    smartFields=$(jq -r "$smartFilter" "$smartFile" 2>/dev/null)
    if [ -z "$smartFields" ]; then
      ## no answer, or no JSON: the drive is listed with nothing read
      smartFields="missing||||||-||||||||||||||"
    fi
    echo "DISK|$driveKey|$driveDisk|$smartFields"
    while IFS= read -r attributeLine; do
      if [ -n "$attributeLine" ]; then
        echo "ATTR|$driveKey|$attributeLine"
      fi
    done <<< "$(jq -r "$attributesFilter" "$smartFile" 2>/dev/null)"
  done
  rm -rf "$smartDir"
}

## Snapshots ##

## Prints the SNAPSET row, a SNAPKEEP row for each label the cron files keep, and a SNAP
## row for each snapshot of snapshotDataset, oldest first (see the top).
function SNAPSHOT_ROWS() {
  local cronFile
  local cronLine
  local snapLabel
  local snapKeep
  echo "SNAPSET|$snapshotDataset"
  for cronFile in "${snapshotCronFiles[@]}"; do
    if [ ! -r "$cronFile" ]; then
      continue
    fi
    while IFS= read -r cronLine; do
      snapLabel=$(grep -o -- '--label=[^ ]*' <<< "$cronLine" | head -n 1 | cut -d= -f2)
      snapKeep=$(grep -o -- '--keep=[0-9]*' <<< "$cronLine" | head -n 1 | cut -d= -f2)
      if [ -n "$snapLabel" ] && [ -n "$snapKeep" ]; then
        echo "SNAPKEEP|$snapLabel|$snapKeep"
      fi
    done <<< "$(grep -v '^[[:space:]]*#' "$cronFile" | grep -- '--keep=')"
  done
  zfs list -Hp -t snapshot -o name,creation,used,refer -s creation "$snapshotDataset" 2>/dev/null \
    | sed 's/^[^@]*@//' | tr '|' ' ' | tr '\t' '|' | sed 's/^/SNAP|/'
}

## Status ##

## Rewrites diskstatus.save.txt (see the top), the drives' SMART reads running while the
## pools, datasets and snapshots are read. One disks_status writes at a time
## (diskstatus.lock), and its UPDATED is taken once it holds the lock, before anything
## is read, so a newer status is never replaced by an older one and a status UPDATED at
## or after a time was read after it. Without the lock within statusLockSeconds it
## writes nothing.
function WRITE_STATUS() {
  local tempPath="$ramDisk/diskstatus.$$.tmp"
  local partsDir
  local statusLockFd
  local updatedMs
  exec {statusLockFd}>"$statusLockPath"
  if ! flock -w "$statusLockSeconds" "$statusLockFd"; then
    echo "$(date '+%F %T') disks_status: another status is still being written" >&2
    return 1
  fi
  updatedMs=$(EPOCH_MS)
  partsDir=$(MAKE_TEMP_DIR)
  if [ -z "$partsDir" ]; then
    echo "$(date '+%F %T') disks_status: no temporary folder for the status" >&2
    exec {statusLockFd}>&-
    return 1
  fi
  DISK_ROWS > "$partsDir/disks" &
  POOL_ROWS > "$partsDir/pools"
  DATASET_ROWS > "$partsDir/datasets"
  FS_ROWS > "$partsDir/filesystems"
  SNAPSHOT_ROWS > "$partsDir/snapshots"
  wait
  {
    echo "UPDATED|$updatedMs"
    cat "$partsDir/pools" "$partsDir/datasets" "$partsDir/filesystems" \
      "$partsDir/disks" "$partsDir/snapshots"
  } > "$tempPath"
  rm -rf "$partsDir"
  chmod 0644 "$tempPath"
  mv -f "$tempPath" "$statusPath"
  exec {statusLockFd}>&-
}

REQUIRE_RAMDISK

## Status: the pools, drives and snapshots, printing nothing
if [ "$cmd" == "disks_status" ]; then
  WRITE_STATUS
  exit 0
fi

### end ###

echo "unknown command '$cmd'!"
END_ROUTINE
