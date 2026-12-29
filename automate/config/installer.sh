#!/bin/bash
### ONLY RUN ON THE SERVER!!
### AutoConfig - ProOS for Automate VM
### by Ben Provenzano III

USER1_NAME="tank"
USER1_HOME="/home/$USER1_NAME"
USER1_UID=1000

GROUP_NAME="shared"
GROUP_GID=1000

WWWPATH="/var/www/html"
WWW_NAME="www-data"
WWW_GROUP="www-data"
API_PATH="/opt/nodeapi"

TMPDIR="/tmp/config"

cd $TMPDIR

## Update Sources
apt-get --yes update

## Install Packages
apt-get install -y --no-upgrade --ignore-missing dirmngr ca-certificates bpytop \
 ethtool libdbus-glib-1-dev locales aptitude sudo gnupg scrub binutils nmap pip \
 apt-transport-https wget unzip gnupg rsync curl screen parallel libdbus-1-dev htop \
 autotools-dev autoconf automake build-essential libncursesw5-dev fastfetch \
 avahi-daemon ffmpeg python3-ament-xmllint etherwake wakeonlan npm nodejs

## Remove Packages
apt-get remove -y --purge cron anacron postfix apache2 apache2-data

## Create the shared group 
getent group "$GROUP_NAME" >/dev/null 2>&1 || 
  groupadd -g "$GROUP_GID" "$GROUP_NAME"

## Create the user with no shell
id -u "$USER1_NAME" >/dev/null 2>&1 || 
  useradd -u "$USER1_UID" -g "$GROUP_GID" --home "$USER1_HOME" -s /sbin/nologin "$USER1_NAME"

## Time Zone (the node API answers it to the controllers that keep a clock, /api/time)
TIME_ZONE="America/New_York"
ln -sf "/usr/share/zoneinfo/$TIME_ZONE" /etc/localtime
echo "$TIME_ZONE" > /etc/timezone

## CSS Minifier
mkdir -p /usr/lib/jvm/java-8-openjdk-amd64
apt-get install -y --no-upgrade --ignore-missing yui-compressor default-jre-headless
ln -sf /usr/lib/jvm/default-java /usr/lib/jvm/java-8-openjdk-amd64/jre
if [ ! -e "/usr/local/bin/uglifyjs" ]; then
  ## Minify JS
  npm install uglify-js -g
fi

## Install Replacement Logger
apt-get remove --purge -y rsyslog
apt-get install -y --no-upgrade busybox-syslogd
echo "Run command 'logread' to check system logs"
dpkg --purge rsyslog
rm -f /var/log/messages
rm -f /var/log/syslog

## Network Sysctl Settings (only net.* settings can be changed in an LXC)
cp -f $TMPDIR/sysctl-net.conf /etc/sysctl.d/90-net.conf
chmod 644 /etc/sysctl.d/90-net.conf
chown root:root /etc/sysctl.d/90-net.conf
rm -f /etc/sysctl.conf
systemctl restart systemd-sysctl

## Remove Legacy Boot Service
rm -f /etc/systemd/system/multi-user.target.wants/rc-local.service
rm -f /etc/systemd/system/rc-local.service
rm -f /etc/rc.local

## Disable Root Password
passwd -d root

## Auto SSH Login Key for root
mkdir -p /root/.ssh
cp -f $TMPDIR/authorized_keys /root/.ssh/

## SSH Configuration
cp -f $TMPDIR/sshd_config /etc/ssh/
chmod 644 /etc/ssh/sshd_config
chown root:root /etc/ssh/sshd_config

## Profile Configuration
cp -f $TMPDIR/profile /root/.profile
chmod +x /root/.profile
chown root:root /root/.profile
touch /root/.hushlogin
chmod 644 /root/.hushlogin
chown root:root /root/.hushlogin

## Allow Ping Raw Sockets
setcap cap_net_raw+p /usr/bin/ping

## Node.JS API Server
cp -f $TMPDIR/nodeapi.service /etc/systemd/system/
chmod 644 /etc/systemd/system/nodeapi.service
chown root:root /etc/systemd/system/nodeapi.service
## its files are installed with the website below, by www-install.sh

## Light Web Server
apt-get install -y --no-upgrade lighttpd
cp -f $TMPDIR/lighttpd.conf /etc/lighttpd/
chmod 644 /etc/lighttpd/lighttpd.conf
chown root:root /etc/lighttpd/lighttpd.conf
cp -f $TMPDIR/lighttpd.service /etc/systemd/system/
chmod 644 /etc/systemd/system/lighttpd.service
chown root:root /etc/systemd/system/lighttpd.service

## SSL Certificates
cp -f $TMPDIR/ssl_cert.pem /etc/lighttpd/
chmod 644 /etc/lighttpd/ssl_cert.pem
chown root:root /etc/lighttpd/ssl_cert.pem
cp -f $TMPDIR/root_ca.crt /etc/lighttpd/
chmod 644 /etc/lighttpd/root_ca.crt
chown root:root /etc/lighttpd/root_ca.crt

## Base website files
mkdir -p $WWWPATH
chown -R "$WWW_NAME":"$WWW_GROUP" $TMPDIR/html
rsync -a -t --delete --exclude='/ram/' $TMPDIR/html/ $WWWPATH/
mkdir -p /var/www/sessions
chmod -R g+rx /var/www/sessions
chown -R "$WWW_NAME":"$WWW_GROUP" /var/www/sessions
mkdir -p /var/www/uploads
chmod -R g+rx /var/www/uploads
chown -R "$WWW_NAME":"$WWW_GROUP" /var/www/uploads

## Install the node API and minify the website
## www-install.sh (www/install.sh) copies the API's new and changed files, deletes ones no
## longer deployed, runs npm install when its packages changed, and minifies the site
bash $TMPDIR/www-install.sh "$TMPDIR/nodeapi" "$API_PATH" "$WWWPATH"
chown -R root:root $API_PATH

## Website permissions
rm -f /etc/sudoers.d/www-perms
sh -c "touch /etc/sudoers.d/www-perms"
sh -c "echo \"tank ALL=(root) NOPASSWD:/usr/bin/nmap\" >> /etc/sudoers.d/www-perms"
chown root:root /etc/sudoers.d/www-perms
chmod u=rwx,g=rx,o=rx /etc/sudoers.d/www-perms
chmod u=r,g=r,o= /etc/sudoers.d/www-perms

## Services configuration
systemctl daemon-reload
systemctl enable nodeapi
systemctl enable lighttpd
systemctl restart nodeapi
systemctl restart lighttpd

## Clean-up
rm -rf $TMPDIR
apt-get autoremove -y
apt-get clean -y
apt-get autoclean -y

exit