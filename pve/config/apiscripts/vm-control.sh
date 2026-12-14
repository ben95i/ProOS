#!/bin/bash
###########################################################
###########################################################
### runs as root ###
## The website's VMs window: writes the state of the Proxmox guests it exposes, and
## starts, shuts down, reboots and stops them. Only the guests listed in one of
## onOffGuests, rebootOnlyGuests and viewOnlyGuests (below) are seen by the website: any
## other is never listed, checked or touched, and a command naming one is refused. The
## list a guest is in says what the website may do with it: start and shut it down,
## only reboot it, or only show it. A guest in more than one list stops the script
## (CHECK_GUEST_LISTS). Their names, types and state come from Proxmox (templates are
## never listed). A running guest counts as up once its SSH server answers on port 22 of
## <name>.<lanDomain>, its Proxmox name (an LXC's hostname) in the LAN's DNS domain, or,
## for one listed in pingTestOnlyGuests, once it answers a ping there.
##
## Usage: vm-control.sh <command> <RAM disk path>
##   vm_status              rewrites <RAM disk>/store/vmstatus.txt, printing nothing
##   vm_start_<id>          starts a stopped guest, then waits until it is up
##   vm_shutdown_<id>       shuts a running guest down cleanly, given shutdownTimeout
##   vm_reboot_<id>         reboots a running guest, then waits until it is up
##   vm_stop_<id>           stops a running guest at once (force stop)
## e.g.   vm-control.sh vm_start_105 /mnt/ramdisk
## Run by apicmds.sh, which file-monitor runs with its output sent to the journal
## (journalctl -t vm-control), where each job's unit logs too: vm_status prints only
## errors, and a job one line as it begins, one as it waits for its guest and one with
## its outcome; refusals, failures and errors go to stderr, kept at warning (WARN_LINE).
## A guest's job runs in its own systemd unit, proos-vm-<id>.service, as the command
## job_<action>_<id>: a job waiting minutes for its guest then holds none of file-monitor's
## slots (so the status keeps being written) and outlives a file-monitor restart, and a
## second job for a guest whose unit still runs is refused.
##
## RAM disk files (the lock in locks/, the rest in store/, temporary files in tmp/):
##   vmstatus.txt          every guest's state, written by vm_status, fields split by "|":
##     UPDATED|<epoch ms>
##     GUEST|<id>|<type>|<name>|<status>|<policy>|<check>|<answered>|<uptime s>|<cpus>|
##           <pve lock>|<job action>|<job phase>|<job outcome>|<job started ms>|
##           <job phase ms>|<job running>
##       UPDATED is when the guests were read, before any of them is: the state is at
##       least that new. type qemu or lxc; status Proxmox's (running, stopped, paused);
##       policy full (onOffGuests), reboot (rebootOnlyGuests) or view (viewOnlyGuests);
##       check ssh, or ping when
##       listed in pingTestOnlyGuests; answered 1, 0 not, - not running; pve lock
##       Proxmox's own lock on the guest (backup, migrate...), empty without one; the job
##       fields are its vmjob file's, empty without one, job running 1 while its unit
##       runs (outcome interrupted for a job whose unit ended before it wrote one)
##   vmjob-<id>.txt        the guest's last job, one line, rewritten at each phase:
##     <action>|<phase>|<outcome>|<started ms>|<phase ms>
##       action start, shutdown, reboot or stop; phase starting, booting (running, waiting
##       until it is up), stopping or rebooting; outcome empty while the job runs, then
##       up, noanswer (running, but its SSH or ping did not answer in upWaitSeconds),
##       stopped, timeout (still running after the shutdown timeout) or failed
##   locks/vmstatus.txt    held while vm_status writes, so the status is written one at
##                         a time and never replaced by an older one

cmd="${1}"
ramDisk="${2}"

## the LAN's DNS domain, after a guest's name for its SSH or ping check
lanDomain="home"
## The guests the website sees, by Proxmox id, split by commas, in three lists: a guest
## listed in one of them is exposed to the website and controlled as that list says,
## and a guest in none is left out of the status, every command naming it refused. A
## guest may be in one list only: one in two stops every command (CHECK_GUEST_LISTS).
## Guests the website starts and shuts down (its switch), and may also reboot or stop
onOffGuests="103,104,105,107"
## Guests the website can only reboot, never start, shut down or stop
rebootOnlyGuests="100,108"
## Guests the website only shows: every job naming one is refused
viewOnlyGuests="101,102,106"
## The exposed guests checked with a ping instead of SSH (up once a ping answers), by
## Proxmox id, split by commas: for a guest with no SSH server. Every other is checked
## with SSH.
pingTestOnlyGuests="100"
## seconds one check waits for the SSH banner or the ping's answer
checkSeconds=2
## how long a start or reboot waits for the guest to be up, and between checks (seconds)
upWaitSeconds=180
upRetrySeconds=3
## seconds vm_status waits for another vm_status to finish writing
statusLockSeconds=15
## seconds a clean shutdown or reboot is given before it counts as timed out
shutdownTimeout=120
## this Proxmox node's name, in its API paths
nodeName=$(hostname -s)
## each guest's job unit: <prefix><id>.service
unitPrefix="proos-vm-"
scriptPath="/usr/bin/vm-control.sh"
pveConfigDir="/etc/pve"

## RAM disk files (their folders are made by file-monitor.service)
storePath="$ramDisk/store"
tmpPath="$ramDisk/tmp"
statusPath="$storePath/vmstatus.txt"
statusLockPath="$ramDisk/locks/vmstatus.txt"
## the journal identifier of each job unit's lines, the one file-monitor's outputRoutes
## gives the vm_* commands
journalTag="vm-control"

## the guest LOAD_GUEST read: its id, type, name, Proxmox tool (qm or pct), policy and
## check (ssh or ping)
guestId=""
guestType=""
guestName=""
guestTool=""
guestPolicy=""
guestCheck=""
## the running job's action, start time, phase, and whether it wrote its outcome
jobAction=""
jobStarted=""
jobPhase=""
jobFinished="no"

## Ends the command unless argument 2 named a RAM disk folder.
function REQUIRE_RAMDISK() {
  if [ -z "$ramDisk" ] || [ ! -d "$ramDisk" ]; then
    echo "$cmd: refused, invalid or missing RAM disk path (argument 2)" >&2
    exit 1
  fi
}

## Prints the time now in epoch milliseconds, the API's own clock (the automate LXC
## shares the host's), so the page can tell a job it asked for from an older one.
function EPOCH_MS() {
  date +%s%3N
}

## Guests ##

## Prints a guest's Proxmox config file's own settings (the part before its first
## [snapshot] section). Usage: GUEST_CONFIG <type> <id>   e.g. GUEST_CONFIG lxc 101
function GUEST_CONFIG() {
  local configType="$1"
  local configId="$2"
  local configPath="$pveConfigDir/qemu-server/$configId.conf"
  if [ "$configType" == "lxc" ]; then
    configPath="$pveConfigDir/lxc/$configId.conf"
  fi
  awk '/^\[/ { exit } { print }' "$configPath" 2>/dev/null
}

## True when a guest id is in a list of ids split by commas (spaces around the commas
## allowed); a whole id only, so 10 is not in "100,101".
## Usage: ID_LISTED <id> <list>   e.g. ID_LISTED 106 "106, 103,102" -> 0
function ID_LISTED() {
  local askedId="$1"
  local idList=",${2//[[:space:]]/},"
  if [[ ! "$askedId" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  [[ "$idList" == *",$askedId,"* ]]
}

## Ends the script when a guest list (onOffGuests, rebootOnlyGuests, viewOnlyGuests)
## holds something other than ids, or one guest is in more than one list, printing
## each problem: the website would not know what it may do with that guest. Empty
## entries (a trailing comma) are skipped.
## e.g. rebootOnlyGuests="100,108" viewOnlyGuests="108" ->
##   "guest 108 is listed in both rebootOnlyGuests and viewOnlyGuests."
function CHECK_GUEST_LISTS() {
  local listName
  local listText
  local listEntry
  local listEntries
  local listsFine="yes"
  ## what is wrong with the lists, gathered into one line
  local listProblems=""
  ## each id seen, by the first list it was in
  local -A firstListOf
  for listName in onOffGuests rebootOnlyGuests viewOnlyGuests; do
    listText="${!listName}"
    listText="${listText//[[:space:]]/}"
    IFS=',' read -r -a listEntries <<< "$listText"
    for listEntry in "${listEntries[@]}"; do
      if [ -z "$listEntry" ]; then
        continue
      fi
      if [[ ! "$listEntry" =~ ^[0-9]+$ ]]; then
        listProblems+="; $listName holds '$listEntry', not a guest id"
        listsFine="no"
        continue
      fi
      if [ -n "${firstListOf[$listEntry]}" ]; then
        if [ "${firstListOf[$listEntry]}" != "$listName" ]; then
          listProblems+="; guest $listEntry is in both ${firstListOf[$listEntry]} and $listName"
          listsFine="no"
        fi
        continue
      fi
      firstListOf[$listEntry]="$listName"
    done
  done
  ## one line, as vm_status runs every few seconds while the VMs window is open
  if [ "$listsFine" != "yes" ]; then
    echo "$cmd: refused, fix the guest lists at the top of $scriptPath$listProblems" >&2
    exit 1
  fi
}

## True when a guest is exposed to the website: listed in onOffGuests,
## rebootOnlyGuests or viewOnlyGuests.
## Usage: GUEST_EXPOSED <id>   e.g. GUEST_EXPOSED 105 || exit 1
function GUEST_EXPOSED() {
  local exposedGuests="$onOffGuests,$rebootOnlyGuests,$viewOnlyGuests"
  ID_LISTED "$1" "$exposedGuests"
}

## Prints a guest's policy, from the list it is in: full (onOffGuests), reboot
## (rebootOnlyGuests) or view (viewOnlyGuests); empty when it is in none.
## Usage: GUEST_POLICY <id>   e.g. GUEST_POLICY 100 -> reboot
function GUEST_POLICY() {
  if ID_LISTED "$1" "$onOffGuests"; then
    echo "full"
  elif ID_LISTED "$1" "$rebootOnlyGuests"; then
    echo "reboot"
  elif ID_LISTED "$1" "$viewOnlyGuests"; then
    echo "view"
  fi
}

## Prints how a guest is checked for being up: ping when listed in pingTestOnlyGuests,
## else ssh. Usage: GUEST_CHECK <id>   e.g. GUEST_CHECK 100 -> ping
function GUEST_CHECK() {
  if ID_LISTED "$1" "$pingTestOnlyGuests"; then
    echo "ping"
  else
    echo "ssh"
  fi
}

## Reads one guest's id, type, name and tool from its Proxmox config, and its policy
## (GUEST_POLICY) and check (GUEST_CHECK), into the guest* variables; returns 1 when Proxmox has no such guest.
## Usage: LOAD_GUEST <id>   e.g. LOAD_GUEST 105 || exit 1
function LOAD_GUEST() {
  local loadId="$1"
  local nameKey
  if [ -e "$pveConfigDir/qemu-server/$loadId.conf" ]; then
    guestType="qemu"
    guestTool="qm"
    nameKey="name"
  elif [ -e "$pveConfigDir/lxc/$loadId.conf" ]; then
    guestType="lxc"
    guestTool="pct"
    nameKey="hostname"
  else
    return 1
  fi
  guestId="$loadId"
  guestName=$(GUEST_CONFIG "$guestType" "$guestId" | awk -F': ' -v key="$nameKey" '$1 == key { print $2; exit }')
  if [ -z "$guestName" ]; then
    guestName="$guestType-$guestId"
  fi
  guestPolicy=$(GUEST_POLICY "$guestId")
  guestCheck=$(GUEST_CHECK "$guestId")
}

## Prints the loaded guest's state as Proxmox has it now: running, stopped, paused...
function GUEST_STATUS() {
  "$guestTool" status "$guestId" 2>/dev/null | awk '$1 == "status:" { print $2; exit }'
}

## True when an SSH server answers on port 22 of a host within checkSeconds: its
## banner begins "SSH-". Usage: SSH_ANSWERS xana.home
function SSH_ANSWERS() {
  local sshHost="$1"
  local bannerStart
  bannerStart=$(timeout "$checkSeconds" bash -c 'exec 3<>"/dev/tcp/$1/22" && head -c 4 <&3' _ "$sshHost" 2>/dev/null)
  [ "$bannerStart" == "SSH-" ]
}

## True when a host answers one ping within checkSeconds. Usage: PING_ANSWERS router.home
function PING_ANSWERS() {
  ping -c 1 -W "$checkSeconds" "$1" > /dev/null 2>&1
}

## True when a guest is up by its check (GUEST_CHECK): its SSH, or its ping, answers.
## Usage: GUEST_ANSWERS <host> <ssh|ping>   e.g. GUEST_ANSWERS router.home ping
function GUEST_ANSWERS() {
  local checkHost="$1"
  local checkKind="$2"
  if [ "$checkKind" == "ping" ]; then
    PING_ANSWERS "$checkHost"
  else
    SSH_ANSWERS "$checkHost"
  fi
}

## True while a guest's job unit runs. Usage: JOB_RUNNING 105
function JOB_RUNNING() {
  systemctl is-active --quiet "$unitPrefix$1.service"
}

## Status ##

## Prints every exposed guest (GUEST_EXPOSED) Proxmox has on this node, templates aside,
## one per line, lowest id first:
## "<id>|<type>|<name>|<status>|<uptime s>|<cpus>|<pve lock>"
## The VMs and the LXCs are read at once, each from Proxmox's live state.
function LIST_GUESTS() {
  local listDir
  local guestKind
  local guestLine
  local jqFilter='.[] | select((.template // 0) != 1)
    | [.vmid, $kind, (.name // ""), (.status // ""), (.uptime // 0), (.cpus // 0),
       (.lock // "")]
    | map(tostring) | join("|")'
  listDir=$(mktemp -d)
  for guestKind in qemu lxc; do
    pvesh get "/nodes/$nodeName/$guestKind" --output-format json 2>/dev/null \
      | jq -r --arg kind "$guestKind" "$jqFilter" > "$listDir/$guestKind" 2>/dev/null &
  done
  wait
  sort -t '|' -k1,1n "$listDir/qemu" "$listDir/lxc" | while IFS= read -r guestLine; do
    if GUEST_EXPOSED "${guestLine%%|*}"; then
      echo "$guestLine"
    fi
  done
  rm -rf "$listDir"
}

## Prints a guest's job fields for its GUEST row: "<action>|<phase>|<outcome>|<started>|
## <phase ms>|<running>", or the empty fields without a job file. A job with no outcome
## whose unit has ended was stopped before it wrote one: interrupted.
## Usage: JOB_FIELDS <id> <running units, " proos-vm-105.service ">
function JOB_FIELDS() {
  local fieldsId="$1"
  local activeUnits="$2"
  local jobPath="$storePath/vmjob-$fieldsId.txt"
  local action=""
  local phase=""
  local outcome=""
  local started=""
  local phaseTime=""
  local running="0"
  if [ -e "$jobPath" ]; then
    IFS='|' read -r action phase outcome started phaseTime < "$jobPath"
  fi
  if [[ "$activeUnits" == *" $unitPrefix$fieldsId.service "* ]]; then
    running="1"
  elif [ -n "$action" ] && [ -z "$outcome" ]; then
    outcome="interrupted"
  fi
  printf '%s|%s|%s|%s|%s|%s\n' "$action" "$phase" "$outcome" "$started" "$phaseTime" "$running"
}

## Rewrites vmstatus.txt (see the top): every guest's row, each running guest
## checked by its check (GUEST_CHECK), all the checks at once. One vm_status writes at a
## time (locks/vmstatus.txt), and its UPDATED is taken once it holds the lock, before the
## guests are read, so a newer status is never replaced by an older one and a status
## UPDATED at or after a time was read after it. Without the lock within
## statusLockSeconds it writes nothing.
function WRITE_STATUS() {
  local tempPath="$tmpPath/vmstatus-$$.txt"
  local statusLockFd
  local updatedMs
  local probeDir
  local guestLines
  local activeUnits
  local rowId rowType rowName rowStatus rowUptime rowCpus rowLock
  local rowPolicy
  local rowCheck
  local answeredState
  local jobFields
  exec {statusLockFd}>"$statusLockPath"
  if ! flock -w "$statusLockSeconds" "$statusLockFd"; then
    return 1
  fi
  updatedMs=$(EPOCH_MS)
  guestLines=$(LIST_GUESTS)
  activeUnits=" $(systemctl list-units --plain --no-legend --state=active,activating "$unitPrefix*.service" 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ') "
  probeDir=$(mktemp -d)
  while IFS='|' read -r rowId rowType rowName rowStatus rowUptime rowCpus rowLock; do
    if [ "$rowStatus" == "running" ]; then
      rowCheck=$(GUEST_CHECK "$rowId")
      (
        if GUEST_ANSWERS "$rowName.$lanDomain" "$rowCheck"; then
          echo "1" > "$probeDir/$rowId"
        else
          echo "0" > "$probeDir/$rowId"
        fi
      ) &
    fi
  done <<< "$guestLines"
  wait
  {
    echo "UPDATED|$updatedMs"
    while IFS='|' read -r rowId rowType rowName rowStatus rowUptime rowCpus rowLock; do
      if [ -z "$rowId" ]; then
        continue
      fi
      answeredState="-"
      if [ -e "$probeDir/$rowId" ]; then
        answeredState=$(cat "$probeDir/$rowId")
      fi
      rowPolicy=$(GUEST_POLICY "$rowId")
      rowCheck=$(GUEST_CHECK "$rowId")
      jobFields=$(JOB_FIELDS "$rowId" "$activeUnits")
      echo "GUEST|$rowId|$rowType|$rowName|$rowStatus|$rowPolicy|$rowCheck|$answeredState|$rowUptime|$rowCpus|$rowLock|$jobFields"
    done <<< "$guestLines"
  } > "$tempPath"
  rm -rf "$probeDir"
  chmod 0644 "$tempPath"
  mv -f "$tempPath" "$statusPath"
  exec {statusLockFd}>&-
}

## Jobs ##

## Prints one log line for the loaded guest, the journal giving its time:
## LOG_LINE "starting" -> "xana (105) start: starting"
function LOG_LINE() {
  echo "$guestName ($guestId) $jobAction: $*"
}

## Prints one log line for the loaded guest to stderr, a refusal or a failure, marked
## <4> so the journal keeps it at warning: systemd-cat and a unit's journal stream both
## read that prefix, and a job unit has one level for stdout and stderr alike.
## WARN_LINE "start failed" -> "<4>xana (105) start: start failed"
function WARN_LINE() {
  echo "<4>$(LOG_LINE "$@")" >&2
}

## Rewrites the guest's job file (see the top) for a phase, or its outcome.
## Usage: WRITE_JOB <phase> [outcome]   e.g. WRITE_JOB booting; WRITE_JOB booting up
function WRITE_JOB() {
  local jobOutcome="$2"
  jobPhase="$1"
  local jobPath="$storePath/vmjob-$guestId.txt"
  local tempPath="$tmpPath/vmjob-$guestId-$$.txt"
  printf '%s|%s|%s|%s|%s\n' "$jobAction" "$jobPhase" "$jobOutcome" "$jobStarted" "$(EPOCH_MS)" > "$tempPath"
  chmod 0644 "$tempPath"
  mv -f "$tempPath" "$jobPath"
}

## Writes the job's outcome and its last log line, a warning unless the job did what it
## was asked (up or stopped). Usage: FINISH_JOB <phase> <outcome> <text>
function FINISH_JOB() {
  local jobOutcome="$2"
  WRITE_JOB "$1" "$jobOutcome"
  jobFinished="yes"
  if [ "$jobOutcome" == "up" ] || [ "$jobOutcome" == "stopped" ]; then
    LOG_LINE "$3"
  else
    WARN_LINE "$3"
  fi
}

## A job's EXIT trap: a job that ended without an outcome (it was killed) failed, in
## the phase it had reached.
function JOB_EXIT() {
  if [ "$jobFinished" != "yes" ]; then
    FINISH_JOB "$jobPhase" failed "interrupted"
  fi
}

## Waits until the loaded guest is up by its check (phase booting): up once its SSH, or
## its ping (pingTestOnlyGuests), answers, noanswer after upWaitSeconds, failed when the
## guest stops meanwhile.
function WAIT_UNTIL_UP() {
  local checkHost="$guestName.$lanDomain"
  local checkName="SSH"
  local waitStart
  local waitedSeconds
  WRITE_JOB booting
  if [ "$guestCheck" == "ping" ]; then
    checkName="ping"
    LOG_LINE "running, waiting for $checkHost to answer a ping"
  else
    LOG_LINE "running, waiting for SSH on $checkHost:22"
  fi
  waitStart=$(date +%s)
  while true; do
    if GUEST_ANSWERS "$checkHost" "$guestCheck"; then
      waitedSeconds=$(( $(date +%s) - waitStart ))
      FINISH_JOB booting up "up, $checkName answered after ${waitedSeconds} s"
      return
    fi
    if [ "$(GUEST_STATUS)" != "running" ]; then
      FINISH_JOB booting failed "stopped before $checkName answered"
      return
    fi
    waitedSeconds=$(( $(date +%s) - waitStart ))
    if [ $waitedSeconds -ge $upWaitSeconds ]; then
      FINISH_JOB booting noanswer "running, but $checkName did not answer in ${upWaitSeconds} s"
      return
    fi
    sleep "$upRetrySeconds"
  done
}

## Runs one job on the loaded guest, in its job unit (see the top).
## Usage: RUN_JOB <start|shutdown|reboot|stop>
function RUN_JOB() {
  local guestState
  jobAction="$1"
  jobStarted=$(EPOCH_MS)
  trap 'JOB_EXIT' EXIT
  trap 'exit 143' TERM INT
  guestState=$(GUEST_STATUS)
  case "$jobAction" in
    start)
      WRITE_JOB starting
      LOG_LINE "starting"
      if [ "$guestState" == "running" ]; then
        FINISH_JOB starting failed "already running"
        return
      fi
      if ! "$guestTool" start "$guestId"; then
        FINISH_JOB starting failed "start failed"
        return
      fi
      WAIT_UNTIL_UP
      ;;
    reboot)
      WRITE_JOB rebooting
      LOG_LINE "rebooting"
      if [ "$guestState" != "running" ]; then
        FINISH_JOB rebooting failed "not running ($guestState)"
        return
      fi
      if ! "$guestTool" reboot "$guestId" --timeout "$shutdownTimeout"; then
        FINISH_JOB rebooting failed "reboot failed or timed out"
        return
      fi
      WAIT_UNTIL_UP
      ;;
    shutdown)
      WRITE_JOB stopping
      LOG_LINE "shutting down (timeout ${shutdownTimeout} s)"
      if [ "$guestState" != "running" ]; then
        FINISH_JOB stopping failed "not running ($guestState)"
        return
      fi
      "$guestTool" shutdown "$guestId" --timeout "$shutdownTimeout"
      if [ "$(GUEST_STATUS)" == "stopped" ]; then
        FINISH_JOB stopping stopped "stopped"
      else
        FINISH_JOB stopping timeout "still running after ${shutdownTimeout} s"
      fi
      ;;
    stop)
      WRITE_JOB stopping
      LOG_LINE "force stopping"
      "$guestTool" stop "$guestId"
      if [ "$(GUEST_STATUS)" == "stopped" ]; then
        FINISH_JOB stopping stopped "stopped"
      else
        FINISH_JOB stopping failed "stop failed"
      fi
      ;;
  esac
}

## Hands a guest's job to its own unit (see the top), unless the guest is refused: not
## exposed (in none of the guest lists), not a Proxmox guest, view only
## (viewOnlyGuests), reboot only and asked for anything but a reboot, or its job unit
## runs.
## Usage: QUEUE_JOB <action> <id>   e.g. QUEUE_JOB start 105
function QUEUE_JOB() {
  local queueAction="$1"
  local queueId="$2"
  jobAction="$queueAction"
  if ! GUEST_EXPOSED "$queueId"; then
    echo "guest $queueId $queueAction: refused, guest $queueId is not exposed to the website" >&2
    return 1
  fi
  if ! LOAD_GUEST "$queueId"; then
    echo "guest $queueId $queueAction: refused, Proxmox has no guest $queueId" >&2
    return 1
  fi
  if [ "$guestPolicy" == "view" ]; then
    WARN_LINE "refused, the guest is view only (viewOnlyGuests)"
    return 1
  fi
  if [ "$guestPolicy" == "reboot" ] && [ "$queueAction" != "reboot" ]; then
    WARN_LINE "refused, the guest is reboot only (rebootOnlyGuests)"
    return 1
  fi
  if JOB_RUNNING "$guestId"; then
    WARN_LINE "refused, a job of this guest is still running"
    return 1
  fi
  if ! systemd-run --unit="$unitPrefix$guestId" --collect --quiet \
      --description="ProOS VMs window: $queueAction $guestName ($guestId)" \
      --property=SyslogIdentifier="$journalTag" --property=SyslogLevel=notice \
      "$scriptPath" "job_${queueAction}_${guestId}" "$ramDisk"; then
    ## a job of the guest asked for at the same moment took the unit first: its job file
    ## is left to it
    if JOB_RUNNING "$guestId"; then
      WARN_LINE "refused, a job of this guest is still running"
      return 1
    fi
    jobStarted=$(EPOCH_MS)
    FINISH_JOB starting failed "could not start the job unit"
    return 1
  fi
}

REQUIRE_RAMDISK
CHECK_GUEST_LISTS

## Status: every guest's state, printing nothing (it runs every few seconds while the
## VMs window is open)
if [ "$cmd" == "vm_status" ]; then
  WRITE_STATUS
  exit 0
fi

## A guest's job, asked for by the website: handed to its own unit
if [[ "$cmd" =~ ^vm_(start|shutdown|reboot|stop)_([0-9]+)$ ]]; then
  QUEUE_JOB "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
  exit
fi

## A guest's job, run in its unit by QUEUE_JOB
if [[ "$cmd" =~ ^job_(start|shutdown|reboot|stop)_([0-9]+)$ ]]; then
  ## kept first: GUEST_EXPOSED's own match replaces BASH_REMATCH
  runAction="${BASH_REMATCH[1]}"
  runId="${BASH_REMATCH[2]}"
  if ! GUEST_EXPOSED "$runId"; then
    echo "<4>guest $runId: refused, not exposed to the website" >&2
    exit 1
  fi
  if ! LOAD_GUEST "$runId"; then
    echo "<4>guest $runId: refused, Proxmox has no guest $runId" >&2
    exit 1
  fi
  RUN_JOB "$runAction"
  exit
fi

### end ###

echo "unknown command '$cmd'" >&2
exit 1
