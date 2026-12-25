#!/bin/bash
### AutoConfig - for Bedroom Lenovo ThinkCentre PC
### by Ben Provenzano III

CFGDIR="/tmp/config"

## Add Vivaldi Repo
#apt-get remove --yes --purge google-chrome-stable
rm -f /etc/apt/sources.list.d/google-chrome.list
if [ ! -e "/etc/apt/sources.list.d/vivaldi.list" ]; then
  echo "Adding Vivaldi Repo..."
  wget -qO- https://repo.vivaldi.com/archive/linux_signing_key.pub | \
    gpg --dearmor -o /usr/share/keyrings/vivaldi-keyring.gpg
  echo "deb [signed-by=/usr/share/keyrings/vivaldi-keyring.gpg arch=amd64] https://repo.vivaldi.com/archive/deb/ stable main" | \
    tee /etc/apt/sources.list.d/vivaldi.list
fi

## Update Sources
apt-get --yes update

## Install Packages
apt-get install -y --no-upgrade --ignore-missing dirmngr ca-certificates htop \
 apt-transport-https wget unzip gnupg rsync curl screen ethtool libdbus-1-dev \
 libdbus-glib-1-dev locales gnupg scrub binutils avahi-daemon kodi autofs \
 cifs-utils playerctl fastfetch vivaldi-stable ddcutil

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
## the API was server-min.js and webapi.sh before controller.js
rm -f /opt/nodeapi/server-min.js
rm -f /opt/system/webapi.sh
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
## (level 0 is the display's standby, above)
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
