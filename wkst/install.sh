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

## Lucida Grande, the Snow Leopard theme's font, installed for every user from the Mac's own copy
## in the git-ignored reference folder (wkst/snowleo/theme/sources); skipped where that folder is missing.
## The Mac's copy gives a negative average character width (xAvgCharWidth in its OS/2 tables,
## -1003 and -1071 units), which KDE apps size text by (Dolphin's small status bar cut its text
## short), so the installed copy has it worked out again from the glyphs' widths (1298 and 1377).
## The font is made beside the installed one and renamed over it, only when it differs: running
## apps keep the old file mapped, and one rewritten under them draws random glyphs blank
fontSource="$SCRIPT_DIR/snowleo/theme/sources/mac/System/Library/Fonts/LucidaGrande.ttc"
fontDir="/usr/local/share/fonts/lucida-grande"
fontFile="$fontDir/LucidaGrande.ttc"
fontTemp="$fontDir/.LucidaGrande.ttc.new"
if [ -f "$fontSource" ]; then
    apt-get install -y --no-upgrade --ignore-missing python3-fonttools
    mkdir -p "$fontDir"
    cp "$fontSource" "$fontTemp"
    python3 - "$fontTemp" <<'EOF'
import sys
from fontTools.ttLib import TTCollection

# Each face's average character width from its glyphs, saved over the given collection
fontPath = sys.argv[1]
collection = TTCollection(fontPath)
for font in collection.fonts:
    font['OS/2'].recalcAvgCharWidth(font)
collection.save(fontPath)
EOF
    chmod 644 "$fontTemp"
    chown root:root "$fontTemp"
    if cmp -s "$fontTemp" "$fontFile"; then
        rm -f "$fontTemp"
    else
        mv -f "$fontTemp" "$fontFile"
        fc-cache -f "$fontDir"
    fi
else
    echo "Skipping Lucida Grande: $fontSource not found."
fi

echo "Complete, reboot system for changes to take effect."
exit
