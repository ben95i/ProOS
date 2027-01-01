#!/bin/bash

# Check if the script is running as root
if [ "$EUID" -ne 0 ]; then
    echo "Error: This script must be run as root." >&2
    exit 1
fi
echo "Installing the configuration on wkst..."

# Directory holding this script and the config files it installs
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

mkdir -p /opt/scripts

cp "$SCRIPT_DIR/nvidia-clocklock.service" /etc/systemd/system/nvidia-clocklock.service
chmod 664 /etc/systemd/system/nvidia-clocklock.service
systemctl enable --now nvidia-clocklock.service

## Network shares: autofs mounts the files server's shares on access,
## the SMB shares at /mnt/SMB/<share> and SFTP at /mnt/SFTP
mkdir -p /mnt/SMB
mkdir -p /mnt/SFTP
apt-get install -y --no-upgrade --ignore-missing autofs cifs-utils sshfs sshpass
cp "$SCRIPT_DIR/autofs.conf" /etc/autofs.conf
chmod 644 /etc/autofs.conf
chown root:root /etc/autofs.conf
mkdir -p /etc/auto.master.d
if ! grep -q "^+dir:/etc/auto.master.d" /etc/auto.master; then
    echo "+dir:/etc/auto.master.d" >> /etc/auto.master
fi
cp "$SCRIPT_DIR/files.autofs" /etc/auto.master.d/files.autofs
chmod 644 /etc/auto.master.d/files.autofs
chown root:root /etc/auto.master.d/files.autofs
# 644, not executable: autofs runs an executable map as a program
cp "$SCRIPT_DIR/auto.files" /etc/auto.files
chmod 644 /etc/auto.files
chown root:root /etc/auto.files
cp "$SCRIPT_DIR/auto.sftp" /etc/auto.sftp
chmod 644 /etc/auto.sftp
chown root:root /etc/auto.sftp

cp "$SCRIPT_DIR/sshfs_wrapper.sh" /root/sshfs_wrapper.sh
chmod +x /root/sshfs_wrapper.sh

## Share watchdog: detaches the shares while the files server is down
cp "$SCRIPT_DIR/share-watchdog.sh" /opt/scripts/share-watchdog.sh
chmod 755 /opt/scripts/share-watchdog.sh
chown root:root /opt/scripts/share-watchdog.sh
cp "$SCRIPT_DIR/share-watchdog.service" /etc/systemd/system/share-watchdog.service
chmod 644 /etc/systemd/system/share-watchdog.service
chown root:root /etc/systemd/system/share-watchdog.service
systemctl daemon-reload
systemctl enable autofs.service
systemctl enable share-watchdog.service

## Wallpaper reload: at login, waits for the slideshow's share, then restarts the slideshow
cp "$SCRIPT_DIR/wallpaper-reload.sh" /opt/scripts/wallpaper-reload.sh
chmod 755 /opt/scripts/wallpaper-reload.sh
chown root:root /opt/scripts/wallpaper-reload.sh
cp "$SCRIPT_DIR/wallpaper-reload.desktop" /etc/xdg/autostart/wallpaper-reload.desktop
chmod 644 /etc/xdg/autostart/wallpaper-reload.desktop
chown root:root /etc/xdg/autostart/wallpaper-reload.desktop

cp "$SCRIPT_DIR/bashrc.sh" /home/ben/.bashrc
chmod +x /home/ben/.bashrc
chown ben:ben /home/ben/.bashrc

cp "$SCRIPT_DIR/toggle_split_screen.sh" /opt/scripts/toggle_split_screen.sh
chmod +x /opt/scripts/toggle_split_screen.sh

## No bouncing cursor for ben: set only when his klaunchrc has no value yet,
## so a choice he makes in System Settings > Launch Feedback is kept.
## The KDE config tools run as ben so the setting lands in his ~/.config.
apt-get install -y --no-upgrade --ignore-missing libkf6config-bin
bouncingSetting="$(runuser -u ben -- kreadconfig6 --file klaunchrc --group BusyCursorSettings --key Bouncing)"
if [ -z "$bouncingSetting" ]; then
    runuser -u ben -- kwriteconfig6 --file klaunchrc --group BusyCursorSettings --key Bouncing false
fi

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

## Google Chrome (stable): Google's signing key and apt source, then the package.
## Chrome's package rewrites the same two files when it installs or updates, so they stay current.
chromeKeyring="/usr/share/keyrings/google-chrome.gpg"
chromeKeyURL="https://dl.google.com/linux/linux_signing_key.pub"
apt-get install -y --no-upgrade --ignore-missing wget gpg ca-certificates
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
    cp "$SCRIPT_DIR/google-chrome.sources" /etc/apt/sources.list.d/google-chrome.sources
    chmod 644 /etc/apt/sources.list.d/google-chrome.sources
    chown root:root /etc/apt/sources.list.d/google-chrome.sources
    apt-get update
    apt-get install -y --no-upgrade --ignore-missing google-chrome-stable
fi

echo "Complete, reboot system for changes to take effect."
exit
