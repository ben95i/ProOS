#!/bin/bash
###########################################################
###########################################################
### runs as root ###
## The website's Status window: writes the Proxmox host's state into one status file:
## its version, kernel and uptime, the CPU's use, load and busiest processes, the
## temperatures and fans lm-sensors reads, memory and swap, the bonded links, its
## addresses and traffic, and the main Proxmox packages' versions. Read only: it reads
## /proc, /sys and the tools' own output, and writes only into the RAM disk, which must
## be a tmpfs. The public address is asked of ipecho.net.
##
## Usage: pve-status.sh <command> <RAM disk path>
##   pve_status             rewrites <RAM disk>/pvestatus.save.txt, printing nothing
## e.g.   pve-status.sh pve_status /mnt/ramdisk
## Run by apicmds.sh, which file-monitor runs with its output appended to
## pvelog.save.txt (only errors are printed).
##
## RAM disk files:
##   pvestatus.save.txt    the status, fields split by "|", one row per line; a part the
##                         host could not read has no row, an unknown field is empty:
##     UPDATED|<epoch ms>
##     HOST|<host name>|<pve-manager version>|<kernel>|<uptime s>|<booted epoch ms>
##     LOAD|<1 min>|<5 min>|<15 min>
##     CPU|<model>|<cores>|<threads>|<MHz now, the cores' mean>|<MHz most>|<busy %>|<user %>|<system %>|<I/O wait %>
##       its use over sampleSeconds: CPU|Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz|6|12|3412|4600|8.1|5.1|2.4|0.3
##     TEMP|<chip>|<label>|<°C>|<high °C>|<critical °C>
##       one per temperature lm-sensors reads: TEMP|coretemp-isa-0000|Package id 0|47.0|80.0|100.0
##     FAN|<sensor label>|<name>|<rpm>|<most rpm>
##       one per fan in fanLabels, in its order, the rpm empty when the sensor has no such
##       fan: FAN|fan2|CPU fan|1150|3000
##     MEM|<total kB>|<available kB>|<free kB>|<cache kB>|<swap total kB>|<swap free kB>|<ZFS ARC bytes>
##     BOND|<name>|<mode>|<hash policy>
##       BOND|bond0|IEEE 802.3ad Dynamic link aggregation|layer2+3
##     LINK|<interface>|<up or down>|<Mb/s>|<duplex>|<link failures>
##       one per bonded interface: LINK|nic0|up|1000|full|0
##     ADDR|<interface>|<address/prefix>
##     GATEWAY|<address>
##     PUBLIC|<address>
##     TRAFFIC|<interface>|<received bytes>|<sent bytes>|<errors>|<dropped>
##     PROC|<cpu or memory>|<pid>|<%cpu>|<resident kB>|<user>|<command>|<guest id>|<guest name>
##       the busiest processes by CPU over sampleSeconds (100 is one thread's worth) and
##       by memory, procCount of each, the %cpu empty in the memory list; a process of a
##       guest names it: PROC|cpu|2211|12.3|4299160|root|kvm|105|xana
##     PKG|<package>|<version>
##       one per package in packageNames that pveversion lists: PKG|pve-manager|9.1.1
##   pvestatus.lock         held while pve_status writes, so the status is written one
##                          at a time and never replaced by an older one

cmd="${1}"
ramDisk="${2}"

## the tools' numbers with a decimal point, whatever the host's locale
export LC_ALL=C

## the bond and the bridge whose links, address and traffic are read
bondName="bond0"
bridgeName="vmbr0"
## The fans shown, in order, the CPU fan first: "<sensors label>|<name>|<most rpm>".
## The labels are the fan inputs of the board's nct6776 (`sensors nct6776-isa-0a30`);
## the most rpm sizes each fan's bar.
fanLabels=(
  "fan2|CPU fan|3000"
  "fan1|Front fan|1800"
  "fan3|Rear fan|1800"
)
## the packages whose versions are listed, from `pveversion -v`
packageNames=(proxmox-ve pve-manager qemu-server pve-container pve-qemu-kvm zfsutils-linux lxc-pve)
## how many of the busiest processes are listed, by CPU and by memory
procCount=5
## seconds between the two readings the CPU's and each process's use are worked out from
sampleSeconds=0.5
## the public address's source, and the seconds it may take
publicIpURL="http://ipecho.net/plain"
publicIpSeconds=3
## seconds pve_status waits for another pve_status to finish writing
statusLockSeconds=15

## RAM disk files
statusPath="$ramDisk/pvestatus.save.txt"
statusLockPath="$ramDisk/pvestatus.lock"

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

## Prints text fit for one field: no "|", no line breaks. FIELD_TEXT "a|b" -> "a b"
function FIELD_TEXT() {
  tr '|\n\t' '   ' <<< "$1" | sed -E 's/[[:space:]]+$//'
}

## The host's name, Proxmox version, kernel and uptime as a HOST row.
function HOST_ROW() {
  local pveVersion
  local uptimeSeconds
  local nowSeconds
  local bootedMs
  pveVersion=$(pveversion 2>/dev/null | sed -nE 's#^pve-manager/([^/ ]+).*#\1#p')
  uptimeSeconds=$(cut -d ' ' -f 1 /proc/uptime | cut -d '.' -f 1)
  nowSeconds=$(date +%s)
  bootedMs=$(( (nowSeconds - uptimeSeconds) * 1000 ))
  echo "HOST|$(hostname)|$pveVersion|$(uname -r)|$uptimeSeconds|$bootedMs"
}

## The 1, 5 and 15 minute load averages as a LOAD row.
function LOAD_ROW() {
  local loadOne
  local loadFive
  local loadFifteen
  read -r loadOne loadFive loadFifteen _ < /proc/loadavg
  echo "LOAD|$loadOne|$loadFive|$loadFifteen"
}

## The CPU's model, cores, clock and use as a CPU row; its use is worked out from the
## /proc/stat cpu lines read before and after sampleSeconds:
## "cpu  user nice system idle iowait irq softirq steal ...".
## Usage: CPU_ROW <cpu line before> <cpu line after>
function CPU_ROW() {
  local statBefore="$1"
  local statAfter="$2"
  local cpuModel
  local coresPerSocket
  local socketCount
  local coreCount
  local threadCount
  local mhzNow
  local mhzMost=""
  local maxFreqPath="/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq"
  local cpuUse
  cpuModel=$(sed -nE 's/^model name[[:space:]]*: (.*)$/\1/p' /proc/cpuinfo | head -n 1)
  coresPerSocket=$(lscpu | sed -nE 's/^Core\(s\) per socket:[[:space:]]*([0-9]+)$/\1/p')
  socketCount=$(lscpu | sed -nE 's/^Socket\(s\):[[:space:]]*([0-9]+)$/\1/p')
  coreCount=""
  if [ -n "$coresPerSocket" ] && [ -n "$socketCount" ]; then
    coreCount=$(( coresPerSocket * socketCount ))
  fi
  threadCount=$(nproc --all)
  mhzNow=$(awk -F ': ' '/^cpu MHz/ { total += $2; count += 1 } END { if (count > 0) printf "%d", total / count }' /proc/cpuinfo)
  if [ -r "$maxFreqPath" ]; then
    mhzMost=$(( $(cat "$maxFreqPath") / 1000 ))
  fi
  ## busy is all but idle and I/O wait; user takes nice, system takes the interrupts
  cpuUse=$(printf '%s\n%s\n' "$statBefore" "$statAfter" | awk '
    NR == 1 { for (field = 2; field <= 9; field++) before[field] = $field }
    NR == 2 {
      for (field = 2; field <= 9; field++) {
        change[field] = $field - before[field]
        total += change[field]
      }
      if (total <= 0) { print "|||"; exit }
      userShare = (change[2] + change[3]) / total * 100
      systemShare = (change[4] + change[7] + change[8]) / total * 100
      idleShare = change[5] / total * 100
      waitShare = change[6] / total * 100
      busyShare = 100 - idleShare - waitShare
      printf "%.1f|%.1f|%.1f|%.1f", busyShare, userShare, systemShare, waitShare
    }')
  echo "CPU|$(FIELD_TEXT "$cpuModel")|$coreCount|$threadCount|$mhzNow|$mhzMost|$cpuUse"
}

## Prints each process's CPU time so far as "<pid> <clock ticks>": its utime and stime,
## the 14th and 15th fields of /proc/<pid>/stat, counted after the command name, which
## is in brackets and may hold spaces.
function PROCESS_TICKS() {
  awk '{
      fieldsAfterName = $0
      sub(/^.*\) /, "", fieldsAfterName)
      split(fieldsAfterName, statFields, " ")
      print $1, statFields[12] + statFields[13]
    }' /proc/[0-9]*/stat 2>/dev/null
}

## Every temperature lm-sensors reads as TEMP rows, with its high and critical points
## when the chip gives them, and every fan in fanLabels as FAN rows.
function SENSOR_ROWS() {
  local sensorsJson
  local fanRows
  local fanEntry
  local fanLabel
  local fanName
  local fanMost
  local fanRpm
  sensorsJson=$(sensors -j 2>/dev/null)
  if [ -z "$sensorsJson" ]; then
    echo "$(date '+%F %T') pve_status: sensors gave no reading" >&2
    return
  fi
  ## each chip's features: an object holding <kind><n>_input, and _max and _crit for a
  ## temperature
  jq -r '
    to_entries[] | .key as $chip | .value | to_entries[]
    | select(.value | type == "object")
    | .key as $label | .value as $feature
    | ($feature | to_entries | map(select(.key | endswith("_input"))) | first) as $input
    | select($input != null)
    | if ($input.key | startswith("temp")) then
        ($feature | to_entries | map(select(.key | endswith("_max"))) | first | .value // "") as $high
        | ($feature | to_entries | map(select(.key | endswith("_crit"))) | first | .value // "") as $crit
        | "TEMP|\($chip)|\($label | gsub("[|]"; " "))|\($input.value)|\($high)|\($crit)"
      else empty end' <<< "$sensorsJson" 2>/dev/null
  fanRows=$(jq -r '
    to_entries[] | .value | to_entries[]
    | select(.value | type == "object")
    | .key as $label
    | (.value | to_entries | map(select(.key | test("^fan[0-9]+_input$"))) | first) as $input
    | select($input != null)
    | "\($label)|\($input.value | floor)"' <<< "$sensorsJson" 2>/dev/null)
  for fanEntry in "${fanLabels[@]}"; do
    IFS='|' read -r fanLabel fanName fanMost <<< "$fanEntry"
    fanRpm=$(awk -F '|' -v label="$fanLabel" '$1 == label { print $2; exit }' <<< "$fanRows")
    echo "FAN|$fanLabel|$fanName|$fanRpm|$fanMost"
  done
}

## Memory and swap from /proc/meminfo, and the ZFS ARC's size, as a MEM row. Cache is
## Buffers, Cached and SReclaimable, as free counts it.
function MEMORY_ROW() {
  local arcStatsPath="/proc/spl/kstat/zfs/arcstats"
  local arcBytes=""
  local memoryFields
  if [ -r "$arcStatsPath" ]; then
    arcBytes=$(awk '$1 == "size" { print $3; exit }' "$arcStatsPath")
  fi
  memoryFields=$(awk '{ value[$1] = $2 } END {
      cache = value["Buffers:"] + value["Cached:"] + value["SReclaimable:"]
      printf "%s|%s|%s|%s|%s|%s", value["MemTotal:"], value["MemAvailable:"], value["MemFree:"], cache, value["SwapTotal:"], value["SwapFree:"]
    }' /proc/meminfo)
  echo "MEM|$memoryFields|$arcBytes"
}

## The bond's mode and each of its links as a BOND row and LINK rows, from the
## kernel's bonding status. A link's speed in Mb/s, empty when unknown.
function BOND_ROWS() {
  local bondStatusPath="/proc/net/bonding/$bondName"
  if [ ! -r "$bondStatusPath" ]; then
    echo "$(date '+%F %T') pve_status: $bondStatusPath not found" >&2
    return
  fi
  awk -F ': ' -v bond="$bondName" '
    function printLink() {
      if (linkName != "") {
        printf "LINK|%s|%s|%s|%s|%s\n", linkName, linkState, linkSpeed, linkDuplex, linkFailures
      }
    }
    /^Bonding Mode:/ { bondMode = $2 }
    /^Transmit Hash Policy:/ { hashPolicy = $2; sub(/ \([0-9]+\)$/, "", hashPolicy) }
    /^Slave Interface:/ {
      printLink()
      linkName = $2; linkState = ""; linkSpeed = ""; linkDuplex = ""; linkFailures = ""
    }
    linkName != "" && /^MII Status:/ { linkState = $2 }
    linkName != "" && /^Speed:/ { linkSpeed = $2; sub(/ Mbps$/, "", linkSpeed); if (linkSpeed !~ /^[0-9]+$/) linkSpeed = "" }
    linkName != "" && /^Duplex:/ { linkDuplex = $2 }
    linkName != "" && /^Link Failure Count:/ { linkFailures = $2 }
    END {
      printLink()
      printf "BOND|%s|%s|%s\n", bond, bondMode, hashPolicy
    }' "$bondStatusPath"
}

## The bridge's address, the default gateway and the bond's traffic as ADDR, GATEWAY and
## TRAFFIC rows.
function NETWORK_ROWS() {
  local bridgeAddress
  local gatewayAddress
  local statisticsPath="/sys/class/net/$bondName/statistics"
  local receivedBytes
  local sentBytes
  local errorCount
  local droppedCount
  bridgeAddress=$(ip -4 -o addr show dev "$bridgeName" 2>/dev/null | awk '{ print $4; exit }')
  if [ -n "$bridgeAddress" ]; then
    echo "ADDR|$bridgeName|$bridgeAddress"
  fi
  gatewayAddress=$(ip -4 route show default 2>/dev/null | awk '{ print $3; exit }')
  if [ -n "$gatewayAddress" ]; then
    echo "GATEWAY|$gatewayAddress"
  fi
  if [ -d "$statisticsPath" ]; then
    receivedBytes=$(cat "$statisticsPath/rx_bytes")
    sentBytes=$(cat "$statisticsPath/tx_bytes")
    errorCount=$(( $(cat "$statisticsPath/rx_errors") + $(cat "$statisticsPath/tx_errors") ))
    droppedCount=$(( $(cat "$statisticsPath/rx_dropped") + $(cat "$statisticsPath/tx_dropped") ))
    echo "TRAFFIC|$bondName|$receivedBytes|$sentBytes|$errorCount|$droppedCount"
  fi
}

## Prints the guest a process belongs to as "<id>|<name>", or "|" for the host's own:
## a VM's kvm is in qemu.slice/<id>.scope, a container's processes under lxc/<id>.
## Usage: GUEST_OF_PID <pid>   e.g. GUEST_OF_PID 2211 -> 105|xana
function GUEST_OF_PID() {
  local processId="$1"
  local cgroupText
  local guestId
  local guestName=""
  cgroupText=$(cat "/proc/$processId/cgroup" 2>/dev/null)
  guestId=$(sed -nE 's#.*/qemu\.slice/([0-9]+)\.scope.*#\1#p' <<< "$cgroupText" | head -n 1)
  if [ -n "$guestId" ]; then
    guestName=$(sed -nE 's/^name: *(.*)$/\1/p' "/etc/pve/qemu-server/$guestId.conf" 2>/dev/null | head -n 1)
  else
    guestId=$(sed -nE 's#.*/lxc(\.payload)?[./]([0-9]+)(/.*)?$#\2#p' <<< "$cgroupText" | head -n 1)
    if [ -n "$guestId" ]; then
      guestName=$(sed -nE 's/^hostname: *(.*)$/\1/p' "/etc/pve/lxc/$guestId.conf" 2>/dev/null | head -n 1)
    fi
  fi
  echo "$guestId|$(FIELD_TEXT "$guestName")"
}

## Prints one PROC row for a process: its user, resident memory and command from ps,
## its guest from GUEST_OF_PID; nothing once it has gone.
## Usage: PROC_ROW <cpu or memory> <pid> <%cpu or empty>
##   e.g. PROC_ROW cpu 2211 12.3 -> PROC|cpu|2211|12.3|4299160|root|kvm|105|xana
function PROC_ROW() {
  local listName="$1"
  local processId="$2"
  local cpuPercent="$3"
  local userName
  local residentKb
  local commandName
  read -r userName residentKb commandName <<< "$(ps -o user=,rss=,comm= -p "$processId" 2>/dev/null)"
  if [ -z "$userName" ]; then
    return
  fi
  echo "PROC|$listName|$processId|$cpuPercent|$residentKb|$userName|$(FIELD_TEXT "$commandName")|$(GUEST_OF_PID "$processId")"
}

## The procCount busiest processes by CPU, from their ticks before and after
## sampleSeconds (PROCESS_TICKS), then by resident memory, as PROC rows.
## Usage: PROC_ROWS <ticks before> <ticks after>
function PROC_ROWS() {
  local ticksBefore="$1"
  local ticksAfter="$2"
  local clockTicks
  local busiestLines
  local processId
  local cpuPercent
  clockTicks=$(getconf CLK_TCK)
  ## "<pid> <%cpu>", busiest first: the ticks gained over the sample, as a share of
  ## one thread's ticks in it
  busiestLines=$(awk -v ticksPerSecond="$clockTicks" -v seconds="$sampleSeconds" '
      FNR == NR { before[$1] = $2; next }
      ($1 in before) {
        gained = $2 - before[$1]
        if (gained > 0) {
          printf "%s %.1f\n", $1, gained / (ticksPerSecond * seconds) * 100
        }
      }' <(echo "$ticksBefore") <(echo "$ticksAfter") | sort -k2,2 -rn | head -n "$procCount")
  while read -r processId cpuPercent; do
    if [ -n "$processId" ]; then
      PROC_ROW cpu "$processId" "$cpuPercent"
    fi
  done <<< "$busiestLines"
  busiestLines=$(ps -eo pid= --sort=-rss | head -n "$procCount")
  while read -r processId; do
    if [ -n "$processId" ]; then
      PROC_ROW memory "$processId" ""
    fi
  done <<< "$busiestLines"
}

## The versions of the packages in packageNames as PKG rows, from `pveversion -v`:
## "pve-manager: 9.1.1 (running version: ...)" -> PKG|pve-manager|9.1.1
function PACKAGE_ROWS() {
  local versionText
  local packageName
  local packageVersion
  versionText=$(pveversion -v 2>/dev/null)
  for packageName in "${packageNames[@]}"; do
    packageVersion=$(awk -v name="$packageName:" '$1 == name { print $2; exit }' <<< "$versionText")
    if [ -n "$packageVersion" ]; then
      echo "PKG|$packageName|$packageVersion"
    fi
  done
}

## Prints the public address read into <file> by the background request, as a PUBLIC
## row, when it looks like an IPv4 address.
## Usage: PUBLIC_ROW <file>
function PUBLIC_ROW() {
  local addressPath="$1"
  local publicAddress
  publicAddress=$(head -n 1 "$addressPath" 2>/dev/null | tr -d '[:space:]')
  if [[ "$publicAddress" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
    echo "PUBLIC|$publicAddress"
  fi
}

## Rewrites pvestatus.save.txt (see the top). One pve_status writes at a time
## (pvestatus.lock), and its UPDATED is taken once it holds the lock, before anything is
## read, so a newer status is never replaced by an older one and a status UPDATED at or
## after a time was read after it. The public address is asked for in the background
## while the rest is read, and the CPU's and each process's use are read twice,
## sampleSeconds apart. Without the lock within statusLockSeconds it writes nothing.
function WRITE_STATUS() {
  local tempPath="$ramDisk/pvestatus.$$.tmp"
  local addressPath="$ramDisk/pvestatus.$$.ip.tmp"
  local statusLockFd
  local updatedMs
  local addressPid
  local statBefore
  local statAfter
  local ticksBefore
  local ticksAfter
  exec {statusLockFd}>"$statusLockPath"
  if ! flock -w "$statusLockSeconds" "$statusLockFd"; then
    echo "$(date '+%F %T') pve_status: another status is still being written" >&2
    return 1
  fi
  updatedMs=$(EPOCH_MS)
  curl -s -m "$publicIpSeconds" "$publicIpURL" > "$addressPath" 2>/dev/null &
  addressPid=$!
  statBefore=$(head -n 1 /proc/stat)
  ticksBefore=$(PROCESS_TICKS)
  sleep "$sampleSeconds"
  statAfter=$(head -n 1 /proc/stat)
  ticksAfter=$(PROCESS_TICKS)
  {
    echo "UPDATED|$updatedMs"
    HOST_ROW
    LOAD_ROW
    CPU_ROW "$statBefore" "$statAfter"
    SENSOR_ROWS
    MEMORY_ROW
    BOND_ROWS
    NETWORK_ROWS
    PROC_ROWS "$ticksBefore" "$ticksAfter"
    PACKAGE_ROWS
    wait "$addressPid"
    PUBLIC_ROW "$addressPath"
  } > "$tempPath"
  rm -f "$addressPath"
  chmod 0644 "$tempPath"
  mv -f "$tempPath" "$statusPath"
  exec {statusLockFd}>&-
}

REQUIRE_RAMDISK

## Status: the host's state, printing nothing
if [ "$cmd" == "pve_status" ]; then
  WRITE_STATUS
  exit 0
fi

### end ###

echo "unknown command '$cmd'!"
END_ROUTINE
