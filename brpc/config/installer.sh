#!/bin/bash
### AutoConfig - for Bedroom Lenovo ThinkCentre PC
### by Ben Provenzano III

CFGDIR="/tmp/config"

## Remove Vivaldi: the package with its system config, its apt sources and its signing keys.
## A user's own Vivaldi profile in their home folder is left alone.
vivaldiStatus="$(dpkg-query -W -f='${db:Status-Abbrev}' vivaldi-stable 2>/dev/null)"
if [ -n "$vivaldiStatus" ]; then
  apt-get purge -y vivaldi-stable
fi
rm -f /etc/apt/sources.list.d/vivaldi*.list
rm -f /etc/apt/sources.list.d/vivaldi*.sources
rm -f /usr/share/keyrings/vivaldi*.gpg
rm -f /etc/apt/trusted.gpg.d/vivaldi*.gpg
rm -f /etc/default/vivaldi
rm -rf /opt/vivaldi
rm -rf /var/opt/vivaldi

## Add Google Chrome Repo: Google's signing key and apt source.
## Chrome's package rewrites the same two files when it installs or updates, so they stay current.
chromeKeyring="/usr/share/keyrings/google-chrome.gpg"
chromeKeyURL="https://dl.google.com/linux/linux_signing_key.pub"
# Chrome's older source list and key: apt refuses two sources for one repo that name different keys
rm -f /etc/apt/sources.list.d/google-chrome.list
rm -f /etc/apt/trusted.gpg.d/google-chrome.gpg
if [ ! -s "$chromeKeyring" ]; then
  echo "Adding Google's signing key..."
  # downloaded to a temporary file first, so a failed download never leaves an empty keyring
  chromeKeyDownload="$(mktemp)"
  wget -qO- "$chromeKeyURL" | gpg --dearmor > "$chromeKeyDownload"
  if [ -s "$chromeKeyDownload" ]; then
    cp "$chromeKeyDownload" "$chromeKeyring"
    chmod 644 "$chromeKeyring"
    chown root:root "$chromeKeyring"
  else
    echo "Error: Google's signing key could not be downloaded, Google Chrome was not installed." >&2
  fi
  rm -f "$chromeKeyDownload"
fi
if [ -s "$chromeKeyring" ]; then
  cp -f $CFGDIR/google-chrome.sources /etc/apt/sources.list.d/
  chmod 644 /etc/apt/sources.list.d/google-chrome.sources
  chown root:root /etc/apt/sources.list.d/google-chrome.sources
fi

## Update Sources
apt-get --yes update

## Install Packages
apt-get install -y --no-upgrade --ignore-missing dirmngr ca-certificates htop \
 apt-transport-https wget unzip gnupg rsync curl screen ethtool libdbus-1-dev \
 libdbus-glib-1-dev locales gnupg scrub binutils avahi-daemon kodi autofs \
 cifs-utils playerctl fastfetch ddcutil

## Install Google Chrome (stable), apart from the packages above so a missing Google source does not stop them
if [ -s "$chromeKeyring" ]; then
  apt-get install -y --no-upgrade --ignore-missing google-chrome-stable
fi

## SSH Configuration
cp -f $CFGDIR/sshd_config /etc/ssh/
chmod 644 /etc/ssh/sshd_config
chown root:root /etc/ssh/sshd_config
mkdir -p /root/.ssh
cp -f $CFGDIR/authorized_keys /root/.ssh/
chmod 600 /root/.ssh/authorized_keys
chown root:root /root/.ssh/authorized_keys

## Disable Root Password
passwd -d root

## AutoFS Configuration
cp -f $CFGDIR/auto.master /etc/
chmod 644 /etc/auto.master
chown root:root /etc/auto.master
cp -f $CFGDIR/auto.map /etc/
chmod 644 /etc/auto.map
chown root:root /etc/auto.map
cp -f $CFGDIR/auto.creds /etc/
chmod 400 /etc/auto.creds
chown root:root /etc/auto.creds
mkdir -p /mnt/smb
systemctl enable autofs
systemctl restart autofs

## Remove the old hotkeys (triggerhappy served only them)
rm -f /etc/triggerhappy/triggers.d/hotkeys.conf
if systemctl list-unit-files triggerhappy.service > /dev/null 2>&1; then
  systemctl disable --now triggerhappy
fi

## Display Control (ddcutil, over the video cable's I2C lines)
cp -f $CFGDIR/i2c-modules.conf /etc/modules-load.d/i2c.conf
chmod 644 /etc/modules-load.d/i2c.conf
chown root:root /etc/modules-load.d/i2c.conf
modprobe i2c-dev
cp -f $CFGDIR/display-wake.sh /usr/bin/
chmod 755 /usr/bin/display-wake.sh
chown root:root /usr/bin/display-wake.sh
cp -f $CFGDIR/display-wake.service /etc/systemd/system/
chmod 644 /etc/systemd/system/display-wake.service
chown root:root /etc/systemd/system/display-wake.service
systemctl daemon-reload
systemctl enable display-wake

## Node.JS API Server
apt-get install -y --no-upgrade nodejs npm
mkdir -p /opt/nodeapi
cp -r $CFGDIR/nodeapi/* /opt/nodeapi/
chown -R root:root /opt/nodeapi
mv -f /opt/nodeapi/nodeapi.service /etc/systemd/system/
chmod 644 /etc/systemd/system/nodeapi.service
chown root:root /etc/systemd/system/nodeapi.service
systemctl daemon-reload
cd /opt/nodeapi
npm install
npm audit fix
cd $CFGDIR
systemctl enable nodeapi
systemctl restart nodeapi

## Install Web Server
apt-get install -y --no-upgrade lighttpd
cp -f $CFGDIR/lighttpd.conf /etc/lighttpd/
chmod 644 /etc/lighttpd/lighttpd.conf
chown root:root /etc/lighttpd/lighttpd.conf
cp -f $CFGDIR/lighttpd.service /lib/systemd/system/
chmod 644 /lib/systemd/system/lighttpd.service
chown root:root /lib/systemd/system/lighttpd.service
systemctl enable lighttpd
systemctl restart lighttpd

## WWW Permissions
rm -f /etc/sudoers.d/www-perms
sh -c "touch /etc/sudoers.d/www-perms"
## the API's sleep (controller.js), with its argument
sh -c "echo \"www-data ALL=(root) NOPASSWD:/usr/bin/systemctl suspend\" >> /etc/sudoers.d/www-perms"
## the API's display commands: state, brightness, on, standby
sh -c "echo \"www-data ALL=(root) NOPASSWD:/usr/bin/timeout 10 /usr/bin/ddcutil --terse getvcp D6\" >> /etc/sudoers.d/www-perms"
sh -c "echo \"www-data ALL=(root) NOPASSWD:/usr/bin/timeout 10 /usr/bin/ddcutil --terse getvcp 10\" >> /etc/sudoers.d/www-perms"
sh -c "echo \"www-data ALL=(root) NOPASSWD:/usr/bin/timeout 10 /usr/bin/ddcutil --skip-ddc-checks --noverify setvcp D6 1\" >> /etc/sudoers.d/www-perms"
sh -c "echo \"www-data ALL=(root) NOPASSWD:/usr/bin/timeout 10 /usr/bin/ddcutil --noverify setvcp D6 4\" >> /etc/sudoers.d/www-perms"
## one rule per brightness level, as sudo-rs (Ubuntu's sudo) takes no wildcards in arguments
## (the backlight's levels start at 1: the API sends no level 0)
for brightnessLevel in $(seq 1 100); do
  sh -c "echo \"www-data ALL=(root) NOPASSWD:/usr/bin/timeout 10 /usr/bin/ddcutil --noverify setvcp 10 $brightnessLevel\" >> /etc/sudoers.d/www-perms"
done
chown root:root /etc/sudoers.d/www-perms
chmod u=rwx,g=rx,o=rx /etc/sudoers.d/www-perms
chmod u=r,g=r,o= /etc/sudoers.d/www-perms

## Clean-up
systemctl daemon-reload
rm -rf $CFGDIR
apt-get autoremove -y
apt-get clean -y
apt-get autoclean -y
exit
