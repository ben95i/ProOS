#!/bin/bash
##
## Pi Web Server System Configuration API
##
## Run by the node API (rpi/controller.js) through sudo for the website's
## Wi-Fi selector: servercmds.sh <command> [argument]. Each command's output
## goes to its own file in the RAM folder's store/, ram/store/<command>.txt
## (wifilist -> wifilist.txt), emptied first so it holds only the newest
## run, which the website reads through /api/read?file=<command>. Two
## runs of one command take turns under a lock on that file. As on pve
## (file-monitor.sh), the run's output sits between two marker lines, by
## which the website's /api/svrcmd (shared/nodeapi/svrcmd.js) follows it:
##   @START|<command>|<epoch ms>
##   @END|<command>|<exit code>|<epoch ms>
##   wifilist           the Wi-Fi selector's status and scan (netmode.sh wifilist)
##   wifistatus         the Wi-Fi selector's status alone (netmode.sh wifistatus)
##   wifijoin [base64]  saves a Wi-Fi network and password ("NAME|$|PASSWORD",
##                      URL-safe base64) and joins it, or with none rejoins the
##                      saved one; netmode.sh join goes back if it fails
##   apd                starts the hotspot (rpi.sh apd)
## Any other command is refused with exit code 1 before it has a file, which
## the API reports as a command that could not be run.
##

ramPath="/var/www/html/ram"
## the website's data files, made by preinit.sh
storePath="$ramPath/store"
outputOwner="www-data:www-data"
outputMode="0644"

commandName="$1"
commandArg="$2"

## Prints the date and host name after a command's output and ends the script.
## Usage: EXIT_ROUTINE
EXIT_ROUTINE() {
  local trailerText
  trailerText=$(date)
  trailerText+=" ("
  trailerText+=$(hostname)
  trailerText+=")"
  echo "$trailerText"
  echo " "
  exit
}

## Sends the rest of the script's output to the command's own file: creates
## it with the website's owner, waits for any other run of the same command,
## empties it and writes the @START line; the @END line is written as the
## script exits (FINISH_OUTPUT). lockFd stays open until the script ends.
## Usage: OUTPUT_TO_FILE <command>   e.g. OUTPUT_TO_FILE wifilist
OUTPUT_TO_FILE() {
  local outputPath="$storePath/$1.txt"
  local startTime
  : >> "$outputPath"
  chown "$outputOwner" "$outputPath" 2>/dev/null
  chmod "$outputMode"  "$outputPath" 2>/dev/null
  exec {lockFd}>>"$outputPath"
  flock "$lockFd"
  : > "$outputPath"
  exec >> "$outputPath" 2>&1
  startTime=$(date +%s%3N)
  printf '@START|%s|%s\n' "$1" "$startTime"
  trap FINISH_OUTPUT EXIT
  ## the API's timeout stops the script with TERM: exit, so the @END line is written
  trap 'exit 143' TERM
}

## The EXIT trap: writes the run's @END line with the script's exit code.
## Usage: trap FINISH_OUTPUT EXIT
FINISH_OUTPUT() {
  local exitCode=$?
  local endTime
  endTime=$(date +%s%3N)
  printf '@END|%s|%s|%s\n' "$commandName" "$exitCode" "$endTime"
}

## No command: nothing to name a file after, so the answer goes back to the API.
if [ "$commandName" == "" ]; then
  echo "no argument."
  exit
fi

## Only the Wi-Fi selector's commands are run.
case "$commandName" in
  wifilist|wifistatus|wifijoin|apd)
    ;;
  *)
    echo "unknown command: $commandName"
    exit 1
    ;;
esac

OUTPUT_TO_FILE "$commandName"

## Wi-Fi selector: status lines and a scan, or the status alone
if [ "$commandName" == "wifilist" ] || [ "$commandName" == "wifistatus" ]; then
  /etc/netmode.sh "$commandName"
  EXIT_ROUTINE
fi

## Wi-Fi selector: join a network. The settings go to /tmp/wifidata for
## netmode.sh join, which runs on after this script (the network goes down
## under it) and keeps no lock of this one ({lockFd}>&-).
if [ "$commandName" == "wifijoin" ]; then
  rm -f /tmp/wifidata
  if [ "$commandArg" != "" ]; then
    base64Text=$(echo "$commandArg" | sed "s|-|+|g" | sed "s|_|/|g" | sed "s|@|=|g")
    openssl enc -base64 -d -A <<< "$base64Text" > /tmp/wifidata
    chmod 600 /tmp/wifidata
    echo "joining a new Wi-Fi network."
  else
    echo "rejoining the saved Wi-Fi network."
  fi
  nohup systemd-cat -t netmode /etc/netmode.sh join > /dev/null 2>&1 {lockFd}>&- &
  EXIT_ROUTINE
fi

## Wi-Fi selector: start the hotspot. rpi.sh gets the lock's descriptor
## closed ({lockFd}>&-): netmode.sh, which it starts, keeps running after it
## and must not keep holding the lock.
if [ "$commandName" == "apd" ]; then
  /opt/rpi/rpi.sh apd {lockFd}>&-
  EXIT_ROUTINE
fi
