#!/bin/bash
### Raspberry Pi / Server Communication Script - ProOS
### by Ben Provenzano III
###
### Usage: login <host> [sync | reset | update | reboot | <rpi command>]
###        login <host1,host2,...> [sync | reset | update | reboot | <rpi command>]   (one tmux tile per host)
###        login <module> init <host>
###        login clearkeys | cmds | rmtmp

######## Constants ########

## DNS domain appended to host names, e.g. ".home" (empty uses the bare name)
DOMAIN=""

## repo root on mgmt, the SSH keys folder and the scratch folder for server archives
ROOT_DIR="/mnt/Projects/ProOS"
KEYS_DIR="/mnt/ssh/keys"
WORK_DIR="/opt/deploy"
TEMP_ROOT="$WORK_DIR/.ptmp"

## RAM-only folder holding one ssh-agent per terminal session (tmpfs, never on disk)
USER_ID=$(id -u)
if [ -n "$XDG_RUNTIME_DIR" ]; then
  RUNTIME_BASE="$XDG_RUNTIME_DIR"
else
  RUNTIME_BASE="/dev/shm/proos-$USER_ID"
fi
AGENT_ROOT="$RUNTIME_BASE/ssh-agents"
AGENT_LOCK="$AGENT_ROOT/.lock"

## lifetime of the unlocked keys in a session agent
AGENT_LIFE="8h"

## this script's own path, run through bash by the tiles and the passphrase prompter, so it
## needs no execute bit (files rewritten over SMB lose it)
SCRIPT_PATH=$(readlink -f "$0")

## command line arguments: login <module> <command> <init host>
MODULE="$1"
CMD="$2"
INIT_HOST="$3"

## names that are folders in the repo but not hosts
DENIED_NAMES=("logon" "login" "rpi" "pico" "esp32" "kde" "wkst" "www" "router")

## commands given in place of a host name, handled by HANDLE_STANDALONE_COMMANDS
STANDALONE_COMMANDS=("cmds" "clearkeys" "rmtmp")

## connection settings
SSH_PORT="22"
SSH_TIMEOUT="450ms"
SSH_KEEPALIVE=(-o "ServerAliveInterval=5" -o "ServerAliveCountMax=5")
RSYNC_OPTIONS=(--stats --human-readable --recursive --times --checksum)
RSYNC_EXCLUDES=(--exclude=photos --exclude=sources)

## waits while a Pi reboots into read/write mode, and before a deploy starts
REBOOT_WAIT_SECONDS=25
RETRY_COUNT=4
RETRY_WAIT_SECONDS=10
CANCEL_WAIT_SECONDS=3

## remote commands
SPACER="*********************"
SERVER_UPDATE_CMD="apt-get update; apt-get full-upgrade; apt-get upgrade"
PI_UPDATE_CMD="rpi update"
SVR_INSTALL_CMD="cd /tmp/; tar -xmf config.tar; rm -f config.tar; chmod +x /tmp/config/installer.sh; /tmp/config/installer.sh"
PI_INSTALL_CMD="cd /opt/rpi/config; echo $MODULE > ./hostname; chmod +x ./installer.sh; ./installer.sh"

## the Automate site, sent by the automate and Pi deploys, and its icon builder
SITE_DIR="$ROOT_DIR/www/html"
ICON_BUILDER="$ROOT_DIR/www/fontawesome/build-icons.py"

## where the builder writes on mgmt (the repo is read-only), kept between deploys
ICON_CACHE_DIR="/tmp/proos-fontcache"
ICON_CACHE_LOCK="$ICON_CACHE_DIR/.lock"

######## Variables ########

## "pi" or "nonpi", set by PRGM_INIT
hostMode=""
## host name the commands go to, e.g. "pve" or "brpi"
targetHost=""
## "online" or "offline", set by CHECK_HOST_ONLINE
hostStatus="offline"
## this terminal session's agent folder, set by AGENT_START
sessionDir=""
## ssh options selecting the current host's key, set by SSH_IDENTITY
sshIdentity=()
## "1" once AGENT_LOAD_KEYS has run in this invocation
keysLoaded=""
## server deploy work folder, removed on exit by REMOVE_WORK_FOLDER
workFolder=""
## the site folder a Pi deploy sends, set by PREPARE_PI_SITE
siteSource=""
## "yes" makes a tmux tile wait for a key before it closes, set by HOLD_TILE
tileHoldOpen="no"

######## General Helpers ########

## Exits the script. Unlocked keys stay in the terminal's agent ("login clearkeys" removes them).
EXIT_PRGM(){
  exit
}

## Makes a tmux tile wait for a key before it closes. Called where a run ends on output nobody
## has had the chance to read: an error, a host that is down, an update's or a Pi command's result.
HOLD_TILE(){
  tileHoldOpen="yes"
}

## Prints the items joined by a separator. Example: JOIN_BY ", " files pve  ->  files, pve
JOIN_BY(){
  local separator="$1"
  shift
  local joined="$1"
  shift
  local item
  for item in "$@"; do
    joined="$joined$separator$item"
  done
  echo "$joined"
}

## Prints a key's host name from its file. Example: KEY_NAME /keys/pve.rsa  ->  pve
KEY_NAME(){
  local keyFile="$1"
  basename "$keyFile" .rsa
}

## Returns 0 when a module folder is a server (lxc.conf, qemu.conf or pc.conf marker).
## Example: IS_SERVER_MODULE pve  ->  0,  IS_SERVER_MODULE brpi  ->  1
IS_SERVER_MODULE(){
  local moduleName="$1"
  local moduleDir="$ROOT_DIR/$moduleName"
  if [ -e "$moduleDir/qemu.conf" ] || \
     [ -e "$moduleDir/lxc.conf" ] || \
     [ -e "$moduleDir/pc.conf" ]; then
    return 0
  fi
  return 1
}

## Returns 0 when the first argument equals one of the others. Example: IN_LIST rpi logon rpi wkst  ->  0
IN_LIST(){
  local wantedItem="$1"
  shift
  local listItem
  for listItem in "$@"; do
    if [ "$wantedItem" == "$listItem" ]; then
      return 0
    fi
  done
  return 1
}

## Returns 0 when a name is on the DENIED_NAMES list. Example: IS_DENIED_NAME www  ->  0
IS_DENIED_NAME(){
  local moduleName="$1"
  IN_LIST "$moduleName" "${DENIED_NAMES[@]}"
}

## Prints the SSH key file for a module: its own key for a server, rpi.rsa for a Pi.
## Example: HOST_KEY_FILE pve  ->  /mnt/ssh/keys/pve.rsa,  HOST_KEY_FILE brpi  ->  /mnt/ssh/keys/rpi.rsa
HOST_KEY_FILE(){
  local moduleName="$1"
  if IS_SERVER_MODULE "$moduleName"; then
    echo "$KEYS_DIR/$moduleName.rsa"
  else
    echo "$KEYS_DIR/rpi.rsa"
  fi
}

## Removes the deploy work folder (a server's, or a Pi's site copy), if any.
REMOVE_WORK_FOLDER(){
  if [ -n "$workFolder" ] && [ -d "$workFolder" ]; then
    rm -r "$workFolder"
  fi
  workFolder=""
}

## Runs on every exit through the EXIT trap: removes the work folder. A tmux tile (PROOS_TILE=1)
## closes by itself as the script ends, unless HOLD_TILE asked it to wait for a key first.
EXIT_CLEANUP(){
  REMOVE_WORK_FOLDER
  if [ "$PROOS_TILE" == "1" ] && [ "$tileHoldOpen" == "yes" ]; then
    read -r -s -n 1 -p "Press any key to close this tile..."
    echo
  fi
}

######## Terminal Session SSH Agent ########
## A key has a passphrase when its module folder holds an "ssh.pwd" marker
## ($ROOT_DIR/<module>/ssh.pwd); every marked key shares one passphrase.
## Marked keys are unlocked once per terminal into an ssh-agent whose socket
## is $AGENT_ROOT/<shell pid>/sock. Unmarked keys are used from their file.
## The tmux tiles of "login host1,host2" share the agent of the terminal that opened them.

## Prints a process's start time, empty when the process is gone. Example: PROC_STAMP 4199  ->  1234567
PROC_STAMP(){
  local processId="$1"
  local statLine
  local fieldsAfterName
  statLine=$(cat "/proc/$processId/stat" 2>/dev/null)
  if [ -z "$statLine" ]; then
    return
  fi
  ## The process name may hold spaces, so the fields are read after its closing ")"
  fieldsAfterName="${statLine##*) }"
  echo "$fieldsAfterName" | awk '{print $20}'
}

## Returns 0 when a PID is a running ssh-agent. Example: IS_SSH_AGENT 4213  ->  0
IS_SSH_AGENT(){
  local processId="$1"
  local processName
  processName=$(cat "/proc/$processId/comm" 2>/dev/null)
  if [ "$processName" == "ssh-agent" ]; then
    return 0
  fi
  return 1
}

## Returns the agent state at $SSH_AUTH_SOCK: 0 holds keys, 1 is empty, 2 is not running.
AGENT_STATUS(){
  ssh-add -l > /dev/null 2>&1
}

## Creates the agent root folder, exiting when it is not private to this user.
## Another run may create it at the same moment, so an existing folder is not an error.
AGENT_ROOT_INIT(){
  local agentDir
  for agentDir in "$RUNTIME_BASE" "$AGENT_ROOT"; do
    if [ ! -d "$agentDir" ]; then
      mkdir -m 700 "$agentDir" 2>/dev/null
    fi
    if [ ! -d "$agentDir" ]; then
      echo "Could not create agent folder $agentDir, exiting!"
      HOLD_TILE
      exit 1
    fi
    if [ -L "$agentDir" ] || [ ! -O "$agentDir" ]; then
      echo "Agent folder $agentDir is not owned by this user, exiting!"
      HOLD_TILE
      exit 1
    fi
  done
}

## Runs a command holding a lock file, so other terminals running it wait their turn.
## Returns the command's status, or 1 when the lock file cannot be opened.
## Example: WITH_LOCK "$ICON_CACHE_LOCK" UPDATE_ICON_CACHE
WITH_LOCK(){
  local lockFile="$1"
  shift
  local lockFd
  local result
  if ! exec {lockFd}>"$lockFile"; then
    return 1
  fi
  flock "$lockFd"
  "$@"
  result=$?
  exec {lockFd}>&-
  return "$result"
}

## Runs a command holding the agent lock, so terminals never start, reap or stop agents at once.
## Example: WITH_AGENT_LOCK AGENT_REAP
WITH_AGENT_LOCK(){
  WITH_LOCK "$AGENT_LOCK" "$@"
}

## Stops one session agent and removes its folder. Example: AGENT_STOP "$AGENT_ROOT/3955"
AGENT_STOP(){
  local stopDir="$1"
  local agentPid
  if [ -S "$stopDir/sock" ]; then
    SSH_AUTH_SOCK="$stopDir/sock" ssh-add -D > /dev/null 2>&1
  fi
  if [ -r "$stopDir/pid" ]; then
    agentPid=$(cat "$stopDir/pid")
    if IS_SSH_AGENT "$agentPid"; then
      kill "$agentPid" 2>/dev/null
    fi
  fi
  rm -rf "${stopDir:?}"
}

## Stops every terminal session's agent.
AGENT_STOP_ALL(){
  local agentDir
  for agentDir in "$AGENT_ROOT"/*; do
    if [ -d "$agentDir" ]; then
      AGENT_STOP "$agentDir"
    fi
  done
}

## Stops the agents of terminal sessions that have ended, and agents whose folder was removed.
AGENT_REAP(){
  local agentDir
  local shellPid
  local savedStamp
  local currentStamp
  local agentPid
  local agentCommand
  local agentSocket
  for agentDir in "$AGENT_ROOT"/*; do
    if [ ! -d "$agentDir" ]; then
      continue
    fi
    shellPid=$(basename "$agentDir")
    savedStamp=$(cat "$agentDir/shell" 2>/dev/null)
    currentStamp=$(PROC_STAMP "$shellPid")
    if [ -z "$savedStamp" ] || [ "$currentStamp" != "$savedStamp" ]; then
      AGENT_STOP "$agentDir"
    fi
  done
  for agentPid in $(pgrep -u "$USER_ID" -f "ssh-agent -s -a $AGENT_ROOT/"); do
    if ! IS_SSH_AGENT "$agentPid"; then
      continue
    fi
    agentCommand=$(tr '\0' ' ' < "/proc/$agentPid/cmdline")
    agentSocket=$(echo "$agentCommand" | sed 's/.* -a \([^ ]*\).*/\1/')
    if [ ! -S "$agentSocket" ]; then
      kill "$agentPid" 2>/dev/null
    fi
  done
}

## Connects to this terminal's agent (keyed by the calling shell's PID), starting it when needed.
## A tmux tile uses the agent folder handed to it in PROOS_AGENT_DIR while that agent runs,
## and falls back to its own agent once it has stopped.
AGENT_START(){
  local agentParent
  local inheritedState
  if [ -n "$PROOS_AGENT_DIR" ]; then
    agentParent=$(dirname "$PROOS_AGENT_DIR")
    if [ "$agentParent" == "$AGENT_ROOT" ] && [ -d "$PROOS_AGENT_DIR" ]; then
      sessionDir="$PROOS_AGENT_DIR"
      export SSH_AUTH_SOCK="$sessionDir/sock"
      AGENT_REAP
      AGENT_STATUS
      inheritedState=$?
      if [ "$inheritedState" -ne 2 ]; then
        return
      fi
    fi
  fi
  sessionDir="$AGENT_ROOT/$PPID"
  export SSH_AUTH_SOCK="$sessionDir/sock"
  AGENT_REAP
  AGENT_STATUS
  local agentState=$?
  if [ "$agentState" -ne 2 ]; then
    return
  fi
  rm -rf "${sessionDir:?}"
  mkdir -m 700 "$sessionDir"
  mkdir -m 700 "$sessionDir/pub"
  eval "$(ssh-agent -s -a "$SSH_AUTH_SOCK" -t "$AGENT_LIFE")" > /dev/null
  AGENT_STATUS
  agentState=$?
  if [ "$agentState" -eq 2 ]; then
    echo "Could not start the SSH agent for this terminal, exiting!"
    rm -rf "${sessionDir:?}"
    HOLD_TILE
    exit 1
  fi
  echo "$SSH_AGENT_PID" > "$sessionDir/pid"
  PROC_STAMP "$PPID" > "$sessionDir/shell"
}

## Prints a key file's fingerprint without its passphrase, empty for an old PEM key.
## Example: KEY_FINGERPRINT /keys/pve.rsa  ->  SHA256:AvuPdq...
KEY_FINGERPRINT(){
  local keyFile="$1"
  ssh-keygen -lf "$keyFile" 2>/dev/null | awk '{print $2}'
}

## Prints a key file's public key as loaded in the agent, empty when not loaded.
## New-format keys match by fingerprint; old PEM keys match by the file path the agent lists them under.
## Example: AGENT_PUBLIC_KEY /keys/pve.rsa  ->  ssh-ed25519 AAAA... pve
AGENT_PUBLIC_KEY(){
  local keyFile="$1"
  local fileFingerprint
  local agentKeys
  local agentFingerprints
  local keyIndex
  local agentKey
  local agentComment
  AGENT_STATUS
  local agentState=$?
  if [ "$agentState" -ne 0 ]; then
    return
  fi
  fileFingerprint=$(KEY_FINGERPRINT "$keyFile")
  mapfile -t agentKeys < <(ssh-add -L 2>/dev/null)
  mapfile -t agentFingerprints < <(printf '%s\n' "${agentKeys[@]}" | ssh-keygen -lf - | awk '{print $2}')
  for (( keyIndex = 0; keyIndex < ${#agentKeys[@]}; keyIndex++ )); do
    agentKey="${agentKeys[$keyIndex]}"
    agentComment=$(echo "$agentKey" | cut -d ' ' -f 3-)
    if [ -n "$fileFingerprint" ] && [ "${agentFingerprints[$keyIndex]}" == "$fileFingerprint" ]; then
      echo "$agentKey"
      return
    fi
    if [ -z "$fileFingerprint" ] && [ "$agentComment" == "$keyFile" ]; then
      echo "$agentKey"
      return
    fi
  done
}

## Returns 0 when a key's module is marked with ssh.pwd. rpi.rsa counts any Pi module's marker.
## Example: KEY_NEEDS_PASS /keys/pve.rsa  ->  0 when pve/ssh.pwd exists
KEY_NEEDS_PASS(){
  local keyName
  local markerFile
  local markerModule
  keyName=$(KEY_NAME "$1")
  if [ -f "$ROOT_DIR/$keyName/ssh.pwd" ]; then
    return 0
  fi
  if [ "$keyName" != "rpi" ]; then
    return 1
  fi
  for markerFile in "$ROOT_DIR"/*/ssh.pwd; do
    if [ ! -f "$markerFile" ]; then
      continue
    fi
    markerModule=$(basename "$(dirname "$markerFile")")
    if ! IS_SERVER_MODULE "$markerModule"; then
      return 0
    fi
  done
  return 1
}

## Writes the program ssh-add runs as its passphrase prompter into the session folder and prints
## its path: a two-line script that runs this one through bash, as ssh-add can only run an
## executable file. Example: WRITE_ASKPASS  ->  /run/user/1000/ssh-agents/3955/askpass
WRITE_ASKPASS(){
  local askpassFile="$sessionDir/askpass"
  printf '#!/bin/bash\nexec bash %q "$@"\n' "$SCRIPT_PATH" > "$askpassFile"
  chmod 700 "$askpassFile"
  echo "$askpassFile"
}

## Passphrase prompt that ssh-add runs instead of its own (which names the key file).
## ssh-add passes its prompt as $1 and reads the answer from stdout.
ASKPASS(){
  local sshPrompt="$1"
  local shownPrompt
  local passphrase
  if [[ "$sshPrompt" == Bad* ]]; then
    shownPrompt="Bad passphrase, try again: "
  else
    shownPrompt="Enter passphrase: "
  fi
  printf '%s' "$shownPrompt" > /dev/tty
  read -r -s passphrase < /dev/tty
  echo > /dev/tty
  printf '%s\n' "$passphrase"
  unset passphrase
}

## Unlocks every marked key into the agent with one ssh-add call, so one prompt covers them all.
## A key skipped with Enter is not asked for again this session. Prints e.g. "key(s) files, pve unlocked."
AGENT_LOAD_KEYS(){
  local keyFile
  local missingKeys=()
  local unlockedNames=()
  local publicKey
  local keyName
  local unlockedList
  local askpassFile
  if [ "$keysLoaded" == "1" ]; then
    return
  fi
  keysLoaded="1"
  for keyFile in "$KEYS_DIR"/*.rsa; do
    if ! KEY_NEEDS_PASS "$keyFile"; then
      continue
    fi
    if grep -qxF "$keyFile" "$sessionDir/skipped" 2>/dev/null; then
      continue
    fi
    publicKey=$(AGENT_PUBLIC_KEY "$keyFile")
    if [ -z "$publicKey" ]; then
      missingKeys+=("$keyFile")
    fi
  done
  if [ ${#missingKeys[@]} -eq 0 ]; then
    return
  fi
  echo "Unlocking ${#missingKeys[@]} SSH key(s) for this terminal session (Enter skips a key)..."
  askpassFile=$(WRITE_ASKPASS)
  PROOS_ASKPASS=1 SSH_ASKPASS="$askpassFile" SSH_ASKPASS_REQUIRE=force ssh-add "${missingKeys[@]}" 2>&1 | grep -v "^Identity added"
  for keyFile in "${missingKeys[@]}"; do
    publicKey=$(AGENT_PUBLIC_KEY "$keyFile")
    if [ -z "$publicKey" ]; then
      echo "$keyFile" >> "$sessionDir/skipped"
    else
      keyName=$(KEY_NAME "$keyFile")
      unlockedNames+=("$keyName")
    fi
  done
  if [ ${#unlockedNames[@]} -eq 0 ]; then
    echo "No keys unlocked."
    return
  fi
  unlockedList=$(JOIN_BY ", " "${unlockedNames[@]}")
  echo "key(s) $unlockedList unlocked."
}

## Sets sshIdentity to the options selecting one host's key. A marked key is taken from the agent
## (unlocked on first use) as its public key, so ssh offers no other loaded key; any other key is
## given as its file. Example: SSH_IDENTITY /keys/pve.rsa  ->  (-o IdentitiesOnly=yes -i <pve.pub>)
SSH_IDENTITY(){
  local keyFile="$1"
  local keyName
  local publicKey
  local pubFile
  local pubTemp
  sshIdentity=(-o "IdentitiesOnly=yes")
  if [ ! -f "$keyFile" ]; then
    return
  fi
  if ! KEY_NEEDS_PASS "$keyFile"; then
    sshIdentity+=(-i "$keyFile")
    return
  fi
  AGENT_ROOT_INIT
  WITH_AGENT_LOCK AGENT_START
  AGENT_LOAD_KEYS
  publicKey=$(AGENT_PUBLIC_KEY "$keyFile")
  if [ -z "$publicKey" ]; then
    sshIdentity+=(-i "$keyFile")
    return
  fi
  ## Written to a temp file and moved into place, so another run never reads a partial file
  keyName=$(KEY_NAME "$keyFile")
  pubFile="$sessionDir/pub/$keyName.pub"
  pubTemp=$(mktemp "$sessionDir/pub/.$keyName.XXXXXX")
  echo "$publicKey" > "$pubTemp"
  mv -f "$pubTemp" "$pubFile"
  sshIdentity+=(-i "$pubFile")
}

## Stops this terminal's agent and forgets its keys ("login clearkeys", also the profile's exit trap).
AGENT_CLEAR_SESSION(){
  local clearDir="$AGENT_ROOT/$PPID"
  if [ -d "$clearDir" ]; then
    AGENT_STOP "$clearDir"
    echo "SSH keys cleared from this terminal session."
  else
    echo "No SSH keys cached for this terminal session."
  fi
  AGENT_REAP
}

AGENT_CLEAR(){
  AGENT_ROOT_INIT
  WITH_AGENT_LOCK AGENT_CLEAR_SESSION
}

######## Remote Commands ########

## Sets hostStatus by testing the SSH port of targetHost. Example: CHECK_HOST_ONLINE "yes" exits when down.
CHECK_HOST_ONLINE(){
  local exitWhenDown="$1"
  echo "Testing connection..."
  if nc -zv -w "$SSH_TIMEOUT" "$targetHost" "$SSH_PORT" &> /dev/null; then
    echo "$targetHost's SSH port open, connecting..."
    hostStatus="online"
    return
  fi
  hostStatus="offline"
  if [ "$exitWhenDown" == "yes" ]; then
    echo "$targetHost's SSH port is unreachable, exiting..."
    HOLD_TILE
    EXIT_PRGM
  fi
  echo "$targetHost's SSH port is unreachable, skipping."
}

## Runs ssh to targetHost as a user, with an optional command. Example: SSH_AS root "df -h"
SSH_AS(){
  local remoteUser="$1"
  shift
  ssh -t "${sshIdentity[@]}" "${SSH_KEEPALIVE[@]}" "$remoteUser@$targetHost" "$@"
}

## Runs a command on targetHost as root. Example: REMOTE_RUN "rpi temp"
REMOTE_RUN(){
  local remoteCommand="$1"
  SSH_AS root "$remoteCommand"
}

## Copies a local folder to targetHost. Example: RSYNC_TO_HOST "$ROOT_DIR/rpi" /opt/ --exclude=photos
RSYNC_TO_HOST(){
  local sourcePath="$1"
  local destinationPath="$2"
  shift 2
  local sshCommand="ssh ${sshIdentity[*]} ${SSH_KEEPALIVE[*]}"
  rsync -e "$sshCommand" "${RSYNC_OPTIONS[@]}" "$@" "$sourcePath" "root@$targetHost:$destinationPath"
}

## Returns 0 when targetHost answers one ping.
HOST_PINGS(){
  ping -c 1 "$targetHost" &> /dev/null
}

## Waits for targetHost to come back after a reboot, exiting when it stays down.
WAIT_FOR_HOST(){
  local attempt
  echo "Waiting $REBOOT_WAIT_SECONDS seconds..."
  sleep "$REBOOT_WAIT_SECONDS"
  if HOST_PINGS; then
    echo "Connection established."
    return
  fi
  for (( attempt = 1; attempt <= RETRY_COUNT; attempt++ )); do
    if HOST_PINGS; then
      break
    fi
    echo "Host is down, waiting $RETRY_WAIT_SECONDS more seconds..."
    sleep "$RETRY_WAIT_SECONDS"
  done
  if HOST_PINGS; then
    echo "Connection established."
    return
  fi
  echo "Host is down, exiting..."
  HOLD_TILE
  EXIT_PRGM
}

## Counts down CANCEL_WAIT_SECONDS so a deploy can be cancelled with Ctrl+C.
CANCEL_COUNTDOWN(){
  local secondsLeft="$CANCEL_WAIT_SECONDS"
  while [ "$secondsLeft" -gt 0 ]; do
    printf "\rYou have %2d second(s), to hit Ctrl+C to cancel." "$secondsLeft"
    sleep 1
    secondsLeft=$(( secondsLeft - 1 ))
  done
  echo ""
}

## Reboots targetHost.
REBOOT_HOST(){
  echo "Rebooting $targetHost..."
  REMOTE_RUN "reboot"
}

## Opens a shell on targetHost, exiting when it is down.
SSH_LOGIN(){
  CHECK_HOST_ONLINE "yes"
  SSH_AS "root"
}

## Updates targetHost's packages: apt update and upgrade on a server, "rpi update" on a Pi.
UPDATE_HOST(){
  echo "$SPACER Updating $targetHost $SPACER"
  ## The update's result is the tile's last output, so a tile waits for a key after it
  HOLD_TILE
  if [ "$hostMode" == "nonpi" ]; then
    REMOTE_RUN "$SERVER_UPDATE_CMD"
  else
    REMOTE_RUN "$PI_UPDATE_CMD"
  fi
}

######## Site Icons ########
## The Automate site draws only the Font Awesome icons build-icons.py builds for it, and the repo
## holds none of them: they are built here into the cache folder ICON_CACHE_DIR and copied into
## the copy of the site every deploy sends (automate and every Pi). The cache stays after a
## deploy, so it is built again only when a page names an icon it lacks, or after a reboot
## clears /tmp.

## Prints the builder's check of the cache against the repo's site, indented, and returns its
## status: 0 the cache holds every icon the site names, 1 it does not, 2 the check could not run.
SITE_ICONS_BUILT(){
  local checkStatus
  if ! command -v python3 > /dev/null; then
    echo "  Icons: python3 not found, so the icons were not checked."
    return 2
  fi
  if [ ! -f "$ICON_BUILDER" ]; then
    echo "  Icons: $ICON_BUILDER not found, so the icons were not checked."
    return 2
  fi
  python3 "$ICON_BUILDER" --check --site "$SITE_DIR" --out "$ICON_CACHE_DIR" 2>&1 | sed 's/^/  /'
  checkStatus=${PIPESTATUS[0]}
  return "$checkStatus"
}

## Makes the cache folder when missing; returns 1, printing why, when it cannot be used.
PREPARE_ICON_CACHE(){
  if [ -L "$ICON_CACHE_DIR" ]; then
    echo "  Icons: cache $ICON_CACHE_DIR is a symlink, so it is not used."
    return 1
  fi
  if [ ! -d "$ICON_CACHE_DIR" ]; then
    echo "  Icons: creating the cache $ICON_CACHE_DIR"
    if ! mkdir -p "$ICON_CACHE_DIR"; then
      echo "  Icons: could not create the cache $ICON_CACHE_DIR."
      return 1
    fi
  fi
  if [ ! -w "$ICON_CACHE_DIR" ]; then
    echo "  Icons: cache $ICON_CACHE_DIR is not writable by $(whoami)."
    return 1
  fi
  return 0
}

## Prints when the cache's icon sheet was built. Example: ICON_CACHE_DATE  ->  2026-11-04 10:51
ICON_CACHE_DATE(){
  date -r "$ICON_CACHE_DIR/styles/icons.min.css" '+%Y-%m-%d %H:%M'
}

## Checks the cache against the repo's site and builds the icons into it when it lacks one.
## Returns 0 when the cache holds a build to send: the current one, or, when the build fails,
## the older one it kept (icons added since show blank). Run holding ICON_CACHE_LOCK.
UPDATE_ICON_CACHE(){
  local checkStatus
  local buildStatus
  echo "  Icons: checking the cache $ICON_CACHE_DIR..."
  SITE_ICONS_BUILT
  checkStatus=$?
  if [ "$checkStatus" -eq 0 ]; then
    echo "  Icons: the cache is up to date (built $(ICON_CACHE_DATE)), so nothing is built."
    return 0
  fi
  if [ "$checkStatus" -eq 1 ]; then
    echo "  Icons: building into the cache $ICON_CACHE_DIR..."
    python3 "$ICON_BUILDER" --site "$SITE_DIR" --out "$ICON_CACHE_DIR" 2>&1 | sed 's/^/  /'
    buildStatus=${PIPESTATUS[0]}
    if [ "$buildStatus" -eq 0 ]; then
      echo "  Icons: built into the cache."
      return 0
    fi
    echo "  Icons: build failed (status $buildStatus)."
  fi
  if [ -f "$ICON_CACHE_DIR/styles/icons.min.css" ]; then
    echo "  Icons: WARNING: sending the cache's older build (built $(ICON_CACHE_DATE)); icons added since show blank."
    return 0
  fi
  return 1
}

## Copies one file from the cache into a site copy, printing it and its size. Returns cp's status.
## Example: INJECT_ICON_FILE "fonts/fa-brands.woff2" "$workFolder/html"
INJECT_ICON_FILE(){
  local relativePath="$1"
  local siteFolder="$2"
  local fileBytes
  if ! cp -f "$ICON_CACHE_DIR/$relativePath" "$siteFolder/$relativePath"; then
    echo "  Icons: could not copy $relativePath into $siteFolder."
    return 1
  fi
  fileBytes=$(stat -c %s "$siteFolder/$relativePath")
  echo "  Icons:   $relativePath ($fileBytes bytes)"
  return 0
}

## Copies the cache's fonts and icon sheet into a site copy. The fonts go first, so the sheet
## never names a font not there. Returns 0 when all are copied. Run holding ICON_CACHE_LOCK.
## Example: INJECT_SITE_ICONS "$workFolder/html"
INJECT_SITE_ICONS(){
  local siteFolder="$1"
  local cachedFont
  local fontName
  echo "  Icons: injecting the cache into the deploy copy $siteFolder:"
  for cachedFont in "$ICON_CACHE_DIR"/fonts/fa-*.woff2; do
    if [ ! -f "$cachedFont" ]; then
      continue
    fi
    fontName=$(basename "$cachedFont")
    if ! INJECT_ICON_FILE "fonts/$fontName" "$siteFolder"; then
      return 1
    fi
  done
  INJECT_ICON_FILE "styles/icons.min.css" "$siteFolder"
}

## Brings the cache up to date and injects it into a site copy. Run holding ICON_CACHE_LOCK, so
## parallel deploys (tmux tiles) never build into the cache, or copy from it, at once.
## Example: WITH_LOCK "$ICON_CACHE_LOCK" CACHED_SITE_ICONS "$workFolder/html"
CACHED_SITE_ICONS(){
  local siteFolder="$1"
  if ! UPDATE_ICON_CACHE; then
    return 1
  fi
  INJECT_SITE_ICONS "$siteFolder"
}

## Puts the site's icons into a copy of it from the cache, building them first when needed, and
## prints every step. Returns 0 when the copy holds them. Example: ICONS_INTO_SITE "$workFolder/html"
ICONS_INTO_SITE(){
  local siteFolder="$1"
  echo "Preparing site icons..."
  if ! PREPARE_ICON_CACHE; then
    echo "  Icons: WARNING: no icons to send, so every icon on the site shows blank."
    return 1
  fi
  ## the copy keeps the repo's file modes, which may be read-only
  chmod -R u+w "$siteFolder"
  if ! WITH_LOCK "$ICON_CACHE_LOCK" CACHED_SITE_ICONS "$siteFolder"; then
    echo "  Icons: WARNING: no icons to send, so every icon on the site shows blank."
    return 1
  fi
  echo "  Icons: injected into this deploy."
  return 0
}

## Picks the site folder a Pi deploy sends: a copy in a work folder with the icons injected, or
## the repo's own (with no icons) when the copy cannot be made. Sets siteSource.
## Example: PREPARE_PI_SITE  ->  siteSource="/opt/deploy/.ptmp/Ab12Cd34E/html"
PREPARE_PI_SITE(){
  siteSource="$SITE_DIR"
  if [ ! -e "$WORK_DIR" ]; then
    echo "Icons: WARNING: scratch path $WORK_DIR not found, so the site goes without icons."
    return
  fi
  REMOVE_WORK_FOLDER
  mkdir -p "$TEMP_ROOT"
  workFolder=$(mktemp -d "$TEMP_ROOT/XXXXXXXXX")
  echo "Copying the site to work folder $workFolder..."
  cp -rp "$SITE_DIR" "$workFolder/html"
  if ICONS_INTO_SITE "$workFolder/html"; then
    siteSource="$workFolder/html"
  fi
}

######## Deployment ########

## Deploys the module to a Pi: switches it to read/write if needed, rsyncs base, www (a copy of
## the site with the icons injected from the cache) and module, runs the installer.
DEPLOY_PI(){
  local diskReport
  CHECK_HOST_ONLINE "yes"
  echo ""
  diskReport=$(REMOTE_RUN "df -h")
  if [[ "$diskReport" == *"overlay"* ]]; then
    echo "Read/only root filesystem detected."
    REMOTE_RUN "rpi rw"
    WAIT_FOR_HOST
  else
    echo "Read/write root filesystem detected."
  fi
  CANCEL_COUNTDOWN
  if [ "$CMD" == "reset" ] || [ "$CMD" == "init" ]; then
    REMOTE_RUN "rm -f /etc/rpi-conf.done"
  fi
  echo "Downloading base software..."
  RSYNC_TO_HOST "$ROOT_DIR/rpi" "/opt/" "${RSYNC_EXCLUDES[@]}"
  PREPARE_PI_SITE
  echo "Downloading website software..."
  RSYNC_TO_HOST "$siteSource/" "/opt/rpi/config/html/" --mkpath
  ## staged beside the site; the Pi installer installs both with www-install.sh (www/install.sh)
  RSYNC_TO_HOST "$ROOT_DIR/www/nodeapi/" "/opt/rpi/config/nodeapi/" --mkpath --delete
  RSYNC_TO_HOST "$ROOT_DIR/www/install.sh" "/opt/rpi/config/www-install.sh"
  echo "Downloading module-specific software..."
  RSYNC_TO_HOST "$ROOT_DIR/$MODULE/" "/opt/rpi/" "${RSYNC_EXCLUDES[@]}" --exclude=/config
  ## the module's config folder goes beside the base's, so its installer.sh and configs
  ## do not replace the base's files of the same name
  RSYNC_TO_HOST "$ROOT_DIR/$MODULE/config/" "/opt/rpi/config/module/" --mkpath --delete
  echo "Starting installer..."
  REMOTE_RUN "$PI_INSTALL_CMD"
  REMOVE_WORK_FOLDER
}

## Deploys a server: tars its config folder (plus the Automate site for automate, with the icons
## injected from the cache), uploads it and runs installer.sh.
DEPLOY_SERVER(){
  if [ ! -e "$WORK_DIR" ]; then
    echo "Scratch path not found, exiting!"
    HOLD_TILE
    EXIT_PRGM
  fi
  mkdir -p "$TEMP_ROOT"
  workFolder=$(mktemp -d "$TEMP_ROOT/XXXXXXXXX")
  echo "Copying files to work folder $workFolder..."
  cp -rf "$ROOT_DIR/$MODULE/config" "$workFolder/"
  if [ "$MODULE" == "automate" ]; then
    echo "Copying website software..."
    cp -rf "$SITE_DIR" "$workFolder/config/"
    cp -rf "$ROOT_DIR/www/nodeapi" "$workFolder/config/"
    cp -f "$ROOT_DIR/www/install.sh" "$workFolder/config/www-install.sh"
    ICONS_INTO_SITE "$workFolder/config/html"
  fi
  echo "Compressing files..."
  COPYFILE_DISABLE=true tar -C "$workFolder" -cf "$workFolder/config.tar" config
  echo "Uploading files..."
  scp -p "${sshIdentity[@]}" "$workFolder/config.tar" "root@$targetHost:/tmp/"
  echo "Running $MODULE deployment script..."
  REMOTE_RUN "$SVR_INSTALL_CMD"
  REMOVE_WORK_FOLDER
}

## Shows the after-deploy menu and runs the chosen action, then exits. Returns 0 only for 'd' (re-deploy).
POST_DEPLOY_MENU(){
  echo "'d' to re-deploy"
  echo "'u' to update packages"
  if [ "$hostMode" == "pi" ]; then
    echo "'r' to reboot in read/only mode"
    echo "'x' to reboot pi"
  else
    echo "'r' to reboot system"
  fi
  echo "'s' for a shell on $targetHost"
  echo "press (any) other key to exit"
  read -p "enter option: " -n 1 -r
  echo
  case "$REPLY" in
    [Dd])
      return 0
      ;;
    [Ss])
      SSH_LOGIN
      ;;
    [Rr])
      if [ "$hostMode" == "pi" ]; then
        REMOTE_RUN "rpi ro"
      else
        REBOOT_HOST
      fi
      ;;
    [Xx])
      if [ "$hostMode" == "pi" ]; then
        REBOOT_HOST
      fi
      ;;
    [Uu])
      UPDATE_HOST
      ;;
  esac
  EXIT_PRGM
}

## Deploys targetHost, then repeats for as long as the menu asks for a re-deploy.
DEPLOY_HOST(){
  while true; do
    if [ "$hostMode" == "nonpi" ]; then
      DEPLOY_SERVER
    else
      DEPLOY_PI
    fi
    POST_DEPLOY_MENU
    echo "Deploying $targetHost..."
  done
}

######## Multiple Hosts ########

## Returns 0 when one name of a host list may be opened in a tile, printing why not otherwise.
## Example: CHECK_TILE_HOST rpi  ->  1, "rpi: hostname not allowed."
CHECK_TILE_HOST(){
  local hostName="$1"
  if IS_DENIED_NAME "$hostName"; then
    echo "$hostName: hostname not allowed."
    return 1
  fi
  if IN_LIST "$hostName" "${STANDALONE_COMMANDS[@]}"; then
    echo "$hostName: not a host, run \"login $hostName\" on its own."
    return 1
  fi
  return 0
}

## Opens one tmux tile per host in a comma separated MODULE, each running "login <host> [CMD]",
## then exits. Every marked key is unlocked here first, so the tiles share this terminal's agent
## and ask for no passphrase. Inside tmux the tiles open as a new window of the current session.
## Example: login brpi,ledwall,pve sync  ->  three tiles, each deploying its host
TILE_LOGIN(){
  local hostNames=()
  local tileHosts=()
  local hostName
  local hostsValid="yes"
  local tileEnvironment
  local tileCommand
  local windowName
  local tmuxSession
  local terminalRows
  local terminalColumns
  local sizeOptions=()
  local tmuxIds
  local windowId
  local firstPaneId
  local hostIndex
  if ! command -v tmux > /dev/null; then
    echo "tmux is not installed, exiting!"
    EXIT_PRGM
  fi
  if [ "$CMD" == "init" ]; then
    echo "init takes one module and one host, exiting!"
    EXIT_PRGM
  fi
  IFS=',' read -r -a hostNames <<< "$MODULE"
  for hostName in "${hostNames[@]}"; do
    if [ -z "$hostName" ]; then
      continue
    fi
    if ! CHECK_TILE_HOST "$hostName"; then
      hostsValid="no"
    fi
    tileHosts+=("$hostName")
  done
  if [ "$hostsValid" == "no" ]; then
    EXIT_PRGM
  fi
  if [ ${#tileHosts[@]} -eq 0 ]; then
    echo "No hosts given, exiting!"
    EXIT_PRGM
  fi
  ## Unlocks the marked keys once; sessionDir stays empty when no host has a marked key
  for hostName in "${tileHosts[@]}"; do
    SSH_IDENTITY "$(HOST_KEY_FILE "$hostName")"
  done
  ## Each tile runs this script through bash (no login shell), with its settings passed through env
  tileEnvironment=(env "PROOS_TILE=1")
  if [ -n "$sessionDir" ]; then
    tileEnvironment+=("PROOS_AGENT_DIR=$sessionDir")
  fi
  windowName=$(JOIN_BY "," "${tileHosts[@]}")
  for (( hostIndex = 0; hostIndex < ${#tileHosts[@]}; hostIndex++ )); do
    hostName="${tileHosts[$hostIndex]}"
    tileCommand=("${tileEnvironment[@]}" bash "$SCRIPT_PATH" "$hostName")
    if [ -n "$CMD" ]; then
      tileCommand+=("$CMD")
    fi
    if [ "$hostIndex" -gt 0 ]; then
      tmux split-window -t "$windowId" "${tileCommand[@]}"
      ## Re-tiled after every split, so a new pane always finds room
      tmux select-layout -t "$windowId" tiled > /dev/null
      continue
    fi
    if [ -n "$TMUX" ]; then
      tmuxIds=$(tmux new-window -P -F '#{window_id} #{pane_id}' -n "$windowName" "${tileCommand[@]}")
    else
      tmuxSession="login-$$"
      ## A detached session is drawn at the terminal's size, so the tiles fit before it attaches
      read -r terminalRows terminalColumns < <(stty size 2>/dev/null)
      if [ -n "$terminalRows" ] && [ -n "$terminalColumns" ]; then
        sizeOptions=(-x "$terminalColumns" -y "$terminalRows")
      fi
      tmuxIds=$(tmux new-session -d -P -F '#{window_id} #{pane_id}' -s "$tmuxSession" -n "$windowName" \
        "${sizeOptions[@]}" "${tileCommand[@]}")
    fi
    read -r windowId firstPaneId <<< "$tmuxIds"
  done
  tmux select-pane -t "$firstPaneId"
  if [ -z "$TMUX" ]; then
    tmux attach-session -t "$tmuxSession"
  fi
  EXIT_PRGM
}

######## Command Line ########

## Prints the usage menu.
SHOW_HELP(){
printf \
'* Pi / Server Configuration and Login Script
by Ben Provenzano III

Logon to ProOS Pi / Server
login "Hostname"

Sync ProOS (quick run config script) Pi / Server
login "Hostname" sync

Reset ProOS (full config script) Pi Only
login "Hostname" reset

Update packages (apt update / upgrade on a server, rpi update on a Pi)
login "Hostname" update

Reboot Pi / Server (a Pi keeps its read/only or read/write mode)
login "Hostname" reboot

Several hosts at once, one tmux tile each (same option for every host)
login "Host1,Host2,Host3" [sync | reset | update | reboot | "rpi command"]

Initialize ProOS (configure a base Pi or reconfigure one) Pi Only
login "Module" init "Hostname"

Forget the SSH keys unlocked in this terminal
login clearkeys
(a key is unlocked once per terminal when its module folder holds "ssh.pwd")

Command Reference List
login cmds

Clean-up Temporary Files
login rmtmp
\n'
}

## Prints the Linux command cheat sheet.
SHOW_COMMAND_REFERENCE(){
printf \
'* Linux Command Reference
by Ben Provenzano III

#### Find a specific string in multiple files
grep -RHIni "\<STRING\>" file or folder

#### Convert binary to single line of base64 (PNG to HTML base64)
openssl base64 -A -in file.bin -out file.base64

#### Convert ZFS stored VM disk to RAW disk image
dd bs=128k if=/dev/rpool/proxmox/vm-100-disk-0 of=file.raw

#### Convert ZFS stored VM disk to QCOW2 disk image
qemu-img convert -f raw -O qcow2 /dev/rpool/proxmox/vm-100-disk-0 file.qcow2
\n'
}

## Stops every session agent and deletes the deploy temp files ("login rmtmp").
REMOVE_TEMP_FILES(){
  echo "deleting temporary files..."
  AGENT_ROOT_INIT
  WITH_AGENT_LOCK AGENT_STOP_ALL
  WITH_AGENT_LOCK AGENT_REAP
  if [ -e "$WORK_DIR" ]; then
    rm -rfv "$TEMP_ROOT"
  else
    rm -rfv /tmp/protmp.*
  fi
}

## Handles the commands that are not host names, exiting after each one.
HANDLE_STANDALONE_COMMANDS(){
  if [ -z "$MODULE" ]; then
    SHOW_HELP
    exit
  fi
  if IS_DENIED_NAME "$MODULE"; then
    echo "Hostname not allowed."
    exit
  fi
  case "$MODULE" in
    cmds)
      SHOW_COMMAND_REFERENCE
      exit
      ;;
    clearkeys)
      AGENT_CLEAR
      exit
      ;;
    rmtmp)
      REMOVE_TEMP_FILES
      exit
      ;;
  esac
}

## Picks the host and key for MODULE, then deploys, runs a Pi command or opens a shell.
PRGM_INIT(){
  HANDLE_STANDALONE_COMMANDS
  if [[ "$MODULE" == *,* ]]; then
    TILE_LOGIN
  fi
  if IS_SERVER_MODULE "$MODULE"; then
    hostMode="nonpi"
  else
    hostMode="pi"
  fi
  SSH_IDENTITY "$(HOST_KEY_FILE "$MODULE")"
  if [ "$CMD" == "reboot" ]; then
    targetHost="$MODULE$DOMAIN"
    CHECK_HOST_ONLINE "yes"
    CANCEL_COUNTDOWN
    REBOOT_HOST
    EXIT_PRGM
  fi
  if [ "$hostMode" == "nonpi" ]; then
    targetHost="$MODULE$DOMAIN"
    if [ "$CMD" == "sync" ]; then
      DEPLOY_HOST
    fi
    if [ "$CMD" == "update" ]; then
      CHECK_HOST_ONLINE "yes"
      UPDATE_HOST
      EXIT_PRGM
    fi
  else
    if [ "$CMD" == "init" ]; then
      targetHost="$INIT_HOST$DOMAIN"
      echo "Initializing $targetHost with the $MODULE module..."
      DEPLOY_HOST
    fi
    targetHost="$MODULE$DOMAIN"
    if [ "$CMD" == "reset" ] || [ "$CMD" == "sync" ]; then
      echo "Starting $targetHost deployment..."
      DEPLOY_HOST
    fi
    if [ -n "$CMD" ]; then
      ## The command's output is all the tile shows, so a tile waits for a key after it
      HOLD_TILE
      REMOTE_RUN "rpi $CMD"
      EXIT_PRGM
    fi
  fi
  SSH_LOGIN
  EXIT_PRGM
}

## MAIN ENTRY POINT ##
## ssh-add runs this script as its passphrase prompter with PROOS_ASKPASS=1
if [ "$PROOS_ASKPASS" == "1" ]; then
  ASKPASS "$1"
  exit
fi
trap EXIT_CLEANUP EXIT
PRGM_INIT
