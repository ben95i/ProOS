#!/bin/bash
## ProOS for RPi, Network Script by Ben Provenzano III
#### RUN FROM '/opt/rpi/rpi.sh CMD'
##############################################

## The Wi-Fi selector's files: the scan kept for hotspot mode (its time is the
## file's), the marker the watchdog idles on while a join runs, the join's lock,
## and the network settings the website's wifijoin hands over (the node API's
## controller.js, which runs as www-data, in its own folder made by nodeapi.service)
scanCachePath="/run/netmode-scan.txt"
joinMarkerPath="/run/netmode-join.active"
joinLockPath="/run/netmode-join.lock"
joinCredsPath="/run/nodeapi/wifidata"
## seconds a join waits, after 'nmcli con up' gives up, before going back
joinSettle=20

READ_CREDS() {
## Read a "NAME|$|PASSWORD" file into credSsid and credPassword
local fileData delimiter='|$|'
fileData=$(cat "$1") || return 1
credSsid=${fileData%"$delimiter"*}
credPassword=${fileData#*"$delimiter"}
}

##############################################

IN_APD_MODE() {
## True if the hotspot profile is currently active.
## NOTE: NetworkManager runs AP mode through wpa_supplicant, NOT hostapd,
## so the old 'pgrep -x hostapd' test never matched.
nmcli -t -f NAME,STATE con show --active 2>/dev/null \
  | grep -q '^RPiHotspot:activated'
}

IN_CLIENT_MODE() {
## True if the Wi-Fi client profile is currently active
nmcli -t -f NAME,STATE con show --active 2>/dev/null \
  | grep -q '^RPiWiFi:activated'
}

WRITE_BOOT_FILE() {
## Copy a file onto the read-only boot partition, remounting it rw for the copy.
## Usage: WRITE_BOOT_FILE /tmp/wifidata /boot/firmware/wpa.conf
mount -o remount,rw /boot/firmware
cp -f "$1" "$2"
mount -o remount,ro /boot/firmware
}

DELETE_BOOT_FILE() {
## Delete a file from the read-only boot partition.
## Usage: DELETE_BOOT_FILE /boot/firmware/wpa.conf
mount -o remount,rw /boot/firmware
rm -fv "$1"
mount -o remount,ro /boot/firmware
}

HOTSPOT_CREDS() {
## Set apdSsid and apdPassword: the custom hotspot in apd.conf, or the
## host name with the default password
if [ -e "/boot/firmware/apd.conf" ] && READ_CREDS /boot/firmware/apd.conf; then
  apdSsid="$credSsid"
  apdPassword="$credPassword"
else
  apdSsid=$(cat /etc/hostname)
  apdPassword="raspberry"
fi
}

##############################################
## Wi-Fi selector status (wifilist, wifistatus): key lines the website reads, each value
## the rest of its line, MODE last of them:
##   SAVED|<client network in wpa.conf>   ADDRESS|<wlan0 IPv4>
##   HOTSPOT|<hotspot name>   HOST|<host name>
##   SIGNAL|<the client connection's signal 0-100, empty off a network>
##   LINK|<ethernet (eth0 has an IPv4 address) | wifi>
##   MODE|<client | hotspot | joining | off>
## then the scan, one line per access point heard:
##   NET|<* in use or ->|<signal 0-100>|<security>|<channel>|<name>
## kept from before the hotspot started while it is on, with its time first:
##   SCANAGE|<epoch ms>
## or why there is none:  SCANERR|<reason>

PRINT_STATUS() {
## Print the status key lines (never a password)
local wifiMode="client" address="" signal="" link="wifi"
if [ -e "/boot/firmware/wpa.conf" ] && READ_CREDS /boot/firmware/wpa.conf; then
  printf 'SAVED|%s\n' "$credSsid"
else
  printf 'SAVED|\n'
fi
address=$(ip -4 -o addr show wlan0 2>/dev/null | awk '{ split($4, cidr, "/"); print cidr[1]; exit }')
printf 'ADDRESS|%s\n' "$address"
HOTSPOT_CREDS
printf 'HOTSPOT|%s\n' "$apdSsid"
printf 'HOST|%s\n' "$(cat /etc/hostname)"
## the signal NetworkManager last measured for the network in use (no rescan)
if [ -e "/sys/class/net/wlan0" ]; then
  signal=$(nmcli -t -f IN-USE,SIGNAL device wifi list ifname wlan0 --rescan no 2>/dev/null | \
    awk -F: '$1 == "*" { print $2; exit }')
fi
printf 'SIGNAL|%s\n' "$signal"
if [ -n "$(ip -4 -o addr show eth0 2>/dev/null)" ]; then
  link="ethernet"
fi
printf 'LINK|%s\n' "$link"
if [ -e "$joinMarkerPath" ]; then
  wifiMode="joining"
elif [ ! -e "/sys/class/net/wlan0" ] || [ -e "/boot/firmware/disable.wifi" ]; then
  wifiMode="off"
elif IN_APD_MODE; then
  wifiMode="hotspot"
fi
printf 'MODE|%s\n' "$wifiMode"
}

PRINT_SCAN_LINES() {
## Turn nmcli's terse scan (IN-USE:SIGNAL:SECURITY:CHAN:SSID, ':' and '\'
## escaped with '\') on stdin into NET lines.
## Example: '*:78:WPA2:6:Pro\:Net' -> 'NET|*|78|WPA2|6|Pro:Net'
local scanLine inUse signal security channel ssid
local slashMark=$'\x01' colonMark=$'\x02'
while IFS= read -r scanLine; do
  scanLine=${scanLine//'\\'/$slashMark}
  scanLine=${scanLine//'\:'/$colonMark}
  IFS=':' read -r inUse signal security channel ssid <<< "$scanLine"
  security=${security//$colonMark/:}
  security=${security//$slashMark/\\}
  ssid=${ssid//$colonMark/:}
  ssid=${ssid//$slashMark/\\}
  if [ "$inUse" != "*" ]; then
    inUse="-"
  fi
  printf 'NET|%s|%s|%s|%s|%s\n' "$inUse" "$signal" "$security" "$channel" "$ssid"
done
}

SCAN_NETWORKS() {
## Scan for networks and print NET lines; returns 1 when the radio cannot scan.
## A fresh scan is asked for; NetworkManager refuses one right after another,
## so its last scan is used then.
local scanFields="IN-USE,SIGNAL,SECURITY,CHAN,SSID" scanOutput
if ! scanOutput=$(timeout 30 nmcli -t -f "$scanFields" device wifi list ifname wlan0 --rescan yes 2>/dev/null); then
  scanOutput=$(timeout 10 nmcli -t -f "$scanFields" device wifi list ifname wlan0 --rescan no 2>/dev/null) || return 1
fi
printf '%s\n' "$scanOutput" | PRINT_SCAN_LINES
}

SAVE_SCAN() {
## Keep a scan for hotspot mode, when the radio cannot scan; done as the hotspot
## starts and on every scan in client mode. A failed scan keeps the last one.
local scanText
if [ ! -e "/sys/class/net/wlan0" ] || IN_APD_MODE; then
  return
fi
scanText=$(SCAN_NETWORKS) || return
if [ -n "$scanText" ]; then
  printf '%s\n' "$scanText" > "$scanCachePath"
fi
}

WIFI_LIST() {
## The Wi-Fi selector's read: the status, then a scan (the kept one while the
## hotspot is on, as the radio cannot scan then)
local scanText scanTime
PRINT_STATUS
if [ -e "$joinMarkerPath" ]; then
  echo "SCANERR|The Pi is switching networks"
  return
fi
if [ ! -e "/sys/class/net/wlan0" ] || [ -e "/boot/firmware/disable.wifi" ]; then
  echo "SCANERR|Wi-Fi is off on this Pi"
  return
fi
if IN_APD_MODE; then
  if [ -s "$scanCachePath" ]; then
    scanTime=$(stat -c %Y "$scanCachePath")
    printf 'SCANAGE|%s000\n' "$scanTime"
    cat "$scanCachePath"
  else
    echo "SCANERR|No scan was kept before the hotspot started"
  fi
  return
fi
if ! scanText=$(SCAN_NETWORKS); then
  echo "SCANERR|The scan failed"
  return
fi
printf '%s\n' "$scanText" > "$scanCachePath"
printf '%s\n' "$scanText"
}

##############################################

JOIN_NETWORK() {
## Join a network from the website (the node API's wifijoin): the one in
## joinCredsPath ("NAME|$|PASSWORD"), saved as wpa.conf, or the saved one when
## there is none. Not joined once CLIENT_MODE ('nmcli con up' waits up to 90s)
## and joinSettle more seconds are over: the previous wpa.conf is put back and
## the previous mode (hotspot or client) started again, so a wrong password
## never leaves the Pi unreachable. The watchdog idles meanwhile (joinMarkerPath).
local previousMode="client" previousCreds="" hadCreds=0 waited=0 joinLock
exec {joinLock}>"$joinLockPath"
if ! flock -n "$joinLock"; then
  echo "A join is already running"
  return 1
fi
touch "$joinMarkerPath"
if IN_APD_MODE; then
  previousMode="apd"
fi
if [ -e "$joinCredsPath" ]; then
  previousCreds=$(mktemp)
  if [ -e "/boot/firmware/wpa.conf" ]; then
    cp -f /boot/firmware/wpa.conf "$previousCreds"
    hadCreds=1
  fi
  WRITE_BOOT_FILE "$joinCredsPath" /boot/firmware/wpa.conf
  rm -f "$joinCredsPath"
fi
echo "Joining the Wi-Fi network (previous mode: $previousMode)"
CLIENT_MODE
while ! IN_CLIENT_MODE && [ "$waited" -lt "$joinSettle" ]; do
  sleep 2
  waited=$((waited + 2))
done
if IN_CLIENT_MODE; then
  echo "Joined the Wi-Fi network"
else
  echo "Could not join the Wi-Fi network, going back to $previousMode mode"
  if [ -n "$previousCreds" ]; then
    if [ "$hadCreds" = "1" ]; then
      WRITE_BOOT_FILE "$previousCreds" /boot/firmware/wpa.conf
    else
      DELETE_BOOT_FILE /boot/firmware/wpa.conf
    fi
  fi
  if [ "$previousMode" = "apd" ]; then
    APD_MODE
  else
    CLIENT_MODE
  fi
fi
if [ -n "$previousCreds" ]; then
  rm -f "$previousCreds"
fi
rm -f "$joinMarkerPath"
}

##############################################

STOP_NET() {
## Tear down networking before building the next mode.
## $1 = mode being switched to: "client" or "apd"
local targetMode="$1" cycleRadio=0
## Clear Firewall Tables
iptables -F
iptables -X
iptables -t nat -F
iptables -t nat -X
## Allow port forwarding
iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE
if [ -e "/sys/class/net/wlan0" ]; then
  ## Power-cycle the radio only when changing between hotspot and
  ## client mode, so the chip fully drops the old mode. A client rebuild
  ## (e.g. by the watchdog) skips this and avoids extra chip resets.
  if [ "$targetMode" = "client" ] && IN_APD_MODE; then cycleRadio=1; fi
  if [ "$targetMode" = "apd" ] && IN_CLIENT_MODE; then cycleRadio=1; fi
  ## Delete Existing Connections (delete also deactivates them)
  nmcli con delete RPiWiFi > /dev/null 2>&1
  nmcli con delete RPiHotspot > /dev/null 2>&1
  if [ "$cycleRadio" = "1" ]; then
    echo "Switching Wi-Fi mode, power-cycling the radio"
    nmcli radio wifi off
    sleep 1
  fi
  ## Turn on Wi-Fi (also recovers a radio left off by a driver reload)
  rfkill unblock wifi
  nmcli radio wifi on
  ## Make sure NM owns the radio and will act on it
  nmcli device set wlan0 managed yes 2>/dev/null
  nmcli device set wlan0 autoconnect yes 2>/dev/null
fi
sleep 2
}

##############################################

CLIENT_MODE(){
## No credentials: fall back to hotspot mode (APD_MODE does the teardown)
if [ -e "/sys/class/net/wlan0" ] && [ ! -e "/boot/firmware/disable.wifi" ] \
   && [ ! -e "/boot/firmware/wpa.conf" ]; then
  echo "No WiFi Configuration Found, Switching to Access Point..."
  APD_MODE
  return
fi
## Stop Networking
STOP_NET client
if [ -e "/boot/firmware/disable.wifi" ]; then
  echo "Wi-Fi Client Mode Disabled."
  return
fi
if [ ! -e "/sys/class/net/wlan0" ]; then
  echo "No WiFi Hardware Found"
  return
fi
## Read Wi-Fi Configuration
if ! READ_CREDS /boot/firmware/wpa.conf; then
  echo "Could not read Wi-Fi configuration"
  return
fi
## Build the complete profile in one step with autoconnect OFF, so
## NetworkManager can't start connecting before the password is set.
## Persistent-reconnect settings (no config files required):
##   autoconnect-retries 0 / auth-retries 0 = keep retrying forever
##   powersave 2 = Wi-Fi power saving disabled
##   band bg = 2.4 GHz only (on 5 GHz a Pi can stop receiving broadcasts,
##             so other hosts can no longer find it by ARP)
nmcli con add type wifi con-name RPiWiFi ifname wlan0 ssid "$credSsid" \
  connection.autoconnect no \
  connection.autoconnect-retries 0 \
  connection.autoconnect-priority 10 \
  connection.auth-retries 0 \
  wifi-sec.key-mgmt wpa-psk \
  wifi-sec.psk "$credPassword" \
  ipv4.may-fail yes \
  ipv6.method disabled \
  802-11-wireless.powersave 2 \
  802-11-wireless.band bg \
  802-11-wireless.cloned-mac-address permanent
## First activation may fail if the AP is not in range yet - once
## autoconnect is on, NetworkManager keeps trying on its own.
nmcli con up RPiWiFi || echo "AP not reachable yet, NetworkManager will keep retrying."
## Profile is complete - now let NetworkManager reconnect it automatically
nmcli con modify RPiWiFi connection.autoconnect yes
}

##############################################

APD_MODE(){
local apdArgs
## Keep a scan for the Wi-Fi selector, as the radio cannot scan as a hotspot
SAVE_SCAN
## Stop Networking
STOP_NET apd
if [ ! -e "/sys/class/net/wlan0" ]; then
  echo "No Wi-Fi Hardware Found"
  return
fi
## Read Custom Hotspot Configuration
HOTSPOT_CREDS
## Hotspot Configuration (network 192.168.10.1/24)
apdArgs=(type wifi ifname wlan0 con-name RPiHotspot
  connection.autoconnect no
  wifi.mode ap wifi.ssid "$apdSsid"
  ipv4.method shared ipv4.addresses "192.168.10.1/24"
  ipv6.method disabled)
if [ -e "/opt/rpi/openapd.mac" ]; then
  ## Open hotspot - reject all incoming access point traffic
  iptables -I FORWARD -i wlan0 -j REJECT
  iptables -I INPUT -i wlan0 -j REJECT
  ## Load allowed MAC addresses file
  readarray macArray < /opt/rpi/openapd.mac
  for macEntry in "${macArray[@]}"; do
    macFields=( ${macEntry//|/ } )
    hostName="${macFields[0]}"
    macAddress="${macFields[1]}"
    if [ -n "$macAddress" ]; then
      echo "allowing $hostName access"
      iptables -I FORWARD -i wlan0 -m mac --mac-source "$macAddress" -j ACCEPT
      iptables -I INPUT -i wlan0 -m mac --mac-source "$macAddress" -j ACCEPT
    fi
  done
  iptables -L -v
else
  ## WPA1 Encryption (Default)
  apdArgs+=(wifi-sec.key-mgmt wpa-psk
    wifi-sec.pairwise ccmp
    wifi-sec.proto wpa
    wifi-sec.psk "$apdPassword"
    wifi-sec.pmf 1)
fi
nmcli con add "${apdArgs[@]}"
nmcli con up RPiHotspot
}

##############################################

case "$1" in

##############################################

boot)
## REQUIRED TO START NETWORKING!!
if [ -e "/boot/firmware/apd.enable" ]; then
  echo "Hotspot network mode"
  APD_MODE
else
  echo "Client network mode"
  CLIENT_MODE
fi
## Run Boot Script
/etc/preinit.sh
exit
;;

client)
## Switch to client network mode
echo "Client network mode"
CLIENT_MODE
exit
;;

delwifi)
## Delete Wi-Fi credentials
DELETE_BOOT_FILE /boot/firmware/wpa.conf
## Switch to hotspot
APD_MODE
exit
;;

apd)
## Switch to access point mode
APD_MODE
exit
;;

join)
## Join the network the website saved, going back if it fails (JOIN_NETWORK)
JOIN_NETWORK
exit
;;

wifilist)
## The website's Wi-Fi selector: status lines, then a scan (WIFI_LIST)
WIFI_LIST
exit
;;
wifistatus)
## The Wi-Fi selector's status lines alone, read while it waits on a switch
PRINT_STATUS
exit
;;

##############################################
## Status commands for other scripts (netwatchdog.sh). They change
## nothing and print nothing but their answer.

inapd)
## Exit 0 if the hotspot profile is active, 1 if not
IN_APD_MODE
exit
;;

inclient)
## Exit 0 if the Wi-Fi client profile is active, 1 if not
IN_CLIENT_MODE
exit
;;

ssid)
## Print the client network name from wpa.conf (never the password);
## exit 1 if it cannot be read. Example output: HomeWiFi
if ! READ_CREDS /boot/firmware/wpa.conf; then
  exit 1
fi
printf '%s\n' "$credSsid"
exit 0
;;

##############################################

*)
echo "RPi Network Startup v12"
echo "by Ben Provenzano III"
echo " "
echo "Enter Valid Arguments."
echo "  boot | client | apd | delwifi | join"
echo "  status: inapd | inclient | ssid | wifilist | wifistatus"
echo "  (the Wi-Fi watchdog is /etc/netwatchdog.sh)"
echo " "
exit 1
;;
esac
