#!/bin/bash
### ONLY RUN ON THE SERVER!!
### AutoConfig - ProOS for Proxmox
### by Ben Provenzano III
###

TMPDIR="/tmp/config"
USER_NAME="tank"
USER_UID=1000
GROUP_NAME="shared"
GROUP_GID=1000

## Create the group if it doesn't already exist
getent group "$GROUP_NAME" >/dev/null 2>&1 || 
  groupadd -g "$GROUP_GID" "$GROUP_NAME"

## Create the user with no home (-M) and no shell if it doesn't exist
id -u "$USER_NAME" >/dev/null 2>&1 || 
  useradd -u "$USER_UID" -g "$GROUP_GID" -M -s /sbin/nologin "$USER_NAME"

## Permission Mappings
cp -f $TMPDIR/subuid /etc/
cp -f $TMPDIR/subgid /etc/
chmod 644 /etc/subuid /etc/subgid
chown root:root /etc/subuid /etc/subgid 

## PVE No-Subscription Enterprise Sources
cp -f $TMPDIR/pve-enterprise.sources /etc/apt/sources.list.d/
chmod 644 /etc/apt/sources.list.d/pve-enterprise.sources
chown root:root /etc/apt/sources.list.d/pve-enterprise.sources
rm -f /etc/apt/sources.list.d/pve-enterprise.list.dpkg-dist
rm -f /etc/apt/sources.list.d/pve-enterprise.list

## Update Sources
apt-get --yes update

## Support Packages
apt-get install -y --no-upgrade --ignore-missing rsync cron zip screen \
 libsasl2-modules intel-microcode postfix ethtool htop apt-transport-https \
 lm-sensors zfs-auto-snapshot smartmontools apcupsd chrony mailutils \
 fastfetch fuse gocryptfs inotify-tools nmap curl rclone jq

## Ethernet Interface Pinning
cp -fR $TMPDIR/50-pve-*.link /usr/local/lib/systemd/network/
chmod -R 644 /usr/local/lib/systemd/network/*.link
chown -R root:root /usr/local/lib/systemd/network/*.link

## Bonded Trunk 802.3ad Network Config
cp -f $TMPDIR/interfaces /etc/network/interfaces
chmod 644 /etc/network/interfaces
chown root:root /etc/network/interfaces

## SSH Configuration
mkdir -p /root/.ssh
cp -f $TMPDIR/authorized_keys /root/.ssh/
chmod 644 /root/.ssh/authorized_keys > /dev/null 2>&1
chown root:root /root/.ssh/authorized_keys > /dev/null 2>&1
cp -f $TMPDIR/sshd_config /etc/ssh/
chmod 644 /etc/ssh/sshd_config
chown root:root /etc/ssh/sshd_config

## Remove Legacy Boot Service
rm -f /etc/systemd/system/proos-boot.service
rm -f /etc/systemd/system/multi-user.target.wants/rc-local.service
rm -f /etc/systemd/system/rc-local.service
rm -f /etc/rc.local

## Nuvoton SuperIO and CPU Temperature Sensor Drivers
cp -f $TMPDIR/sensors-modules.conf /etc/modules-load.d/sensors.conf
chmod 644 /etc/modules-load.d/sensors.conf
chown root:root /etc/modules-load.d/sensors.conf

## Hosts Configuration
cp -f $TMPDIR/hosts /etc/hosts
chmod 644 /etc/hosts
chown root:root /etc/hosts

## Enable Intel IO-MMU (MUST BE USING ZFS RPOOL AS ROOT !!)
cp -f $TMPDIR/grub /etc/default/
chmod +x /etc/default/grub
chown root:root /etc/default/grub
echo "Run update-initramfs -u; proxmox-boot-tool refresh to update GRUB"

## Enable PCI-e Passthrough / GRUB Settings
if [ ! -e "/etc/iommu.enabled" ]; then
  echo "Enabling PCI-e passthrough."
  ## Blacklist Onboard Ethernet Ports
  cp -f $TMPDIR/blacklist.conf /etc/modprobe.d/
  chmod 644 /etc/modprobe.d/blacklist.conf
  chown root:root /etc/modprobe.d/blacklist.conf
  update-initramfs -u
  proxmox-boot-tool refresh
  touch /etc/iommu.enabled
fi

## Non-ZFS Mountpoints
cp -f $TMPDIR/fstab /etc/
chmod 644 /etc/fstab
chown root:root /etc/fstab

## Move Swapfile to Scratch Drive
SWAPFILE="/mnt/pve/scratch/swapfile"
if [ ! -e "/dev/zvol/rpool/swap" ]; then
  echo "Swap file already moved."
else
  echo "Moving Swapfile to Scratch Drive..."
  swapoff /dev/zvol/rpool/swap
  zfs destroy rpool/swap
  fallocate -l 10G $SWAPFILE
  chmod 0600 $SWAPFILE
  chown root:root $SWAPFILE
  mkswap $SWAPFILE
  swapon $SWAPFILE
fi

## Mountpoints
if [ ! -e "/mnt/extbkps" ]; then
  echo "Backup mountpoints do not exist, creating directory."
  mkdir -p /mnt/extbkps
  chown $USER_NAME:$GROUP_NAME /mnt/extbkps
fi
if [ ! -e "/mnt/fusemnts" ]; then
  echo "FUSE mountpoints do not exist, creating directory."
  mkdir -p /mnt/fusemnts
  chown $USER_NAME:$GROUP_NAME /mnt/fusemnts
fi

## Backup Drives
cp -f $TMPDIR/bkpdrives.txt /opt/
chmod 644 /opt/bkpdrives.txt
chown root:root /opt/bkpdrives.txt

## System Check Script: replaced by the Status window's pve-status.sh
rm -f /usr/bin/sys-check

## Kernel Cleanup Script
cp -f $TMPDIR/kernelclean.sh /usr/bin/kernelclean
chmod +x /usr/bin/kernelclean
chown root:root /usr/bin/kernelclean

## Hourly Job Script
cp -f $TMPDIR/hourly.sh /usr/bin/
chmod +x /usr/bin/hourly.sh 
chown root:root /usr/bin/hourly.sh 
cp -f $TMPDIR/hourlyjob.service /etc/systemd/system/
chmod 664 /etc/systemd/system/hourlyjob.service
chown root:root /etc/systemd/system/hourlyjob.service
cp -f $TMPDIR/hourlyjob.timer /etc/systemd/system/
chmod 664 /etc/systemd/system/hourlyjob.timer 
chown root:root /etc/systemd/system/hourlyjob.timer
cp -f $TMPDIR/hourlyjob-sd.service /etc/systemd/system/
chmod 664 /etc/systemd/system/hourlyjob-sd.service
chown root:root /etc/systemd/system/hourlyjob-sd.service

## File Trigger Scripts: file-monitor, and the scripts its triggers run (apiscripts/)
apiScriptsDir="$TMPDIR/apiscripts"
cp -f $TMPDIR/file-monitor.service /etc/systemd/system/
chmod 664 /etc/systemd/system/file-monitor.service
chown root:root /etc/systemd/system/file-monitor.service
cp -f "$apiScriptsDir/apicmds.sh" /usr/bin/
chmod +x /usr/bin/apicmds.sh
chown root:root /usr/bin/apicmds.sh
cp -f "$apiScriptsDir/tank-backup.sh" /usr/bin/
chmod +x /usr/bin/tank-backup.sh
chown root:root /usr/bin/tank-backup.sh
cp -f "$apiScriptsDir/pve-backup.sh" /usr/bin/
chmod +x /usr/bin/pve-backup.sh
chown root:root /usr/bin/pve-backup.sh
cp -f "$apiScriptsDir/vm-control.sh" /usr/bin/
chmod +x /usr/bin/vm-control.sh
chown root:root /usr/bin/vm-control.sh
cp -f "$apiScriptsDir/disk-status.sh" /usr/bin/
chmod +x /usr/bin/disk-status.sh
chown root:root /usr/bin/disk-status.sh
cp -f "$apiScriptsDir/ups-status.sh" /usr/bin/
chmod +x /usr/bin/ups-status.sh
chown root:root /usr/bin/ups-status.sh
cp -f "$apiScriptsDir/pve-status.sh" /usr/bin/
chmod +x /usr/bin/pve-status.sh
chown root:root /usr/bin/pve-status.sh
cp -f $TMPDIR/file-monitor.sh /usr/bin/
chmod +x /usr/bin/file-monitor.sh
chown root:root /usr/bin/file-monitor.sh
systemctl enable file-monitor

## rclone gsync Mount (Google Drive for the files LXC, runs as tank:shared)
cp -f $TMPDIR/fuse.conf /etc/fuse.conf
chmod 644 /etc/fuse.conf
chown root:root /etc/fuse.conf
mkdir -p /etc/rclone
chmod 700 /etc/rclone
chown $USER_NAME:$GROUP_NAME /etc/rclone
if [ -e "/mnt/rclone.conf" ] && [ ! -e "/etc/rclone/rclone.conf" ]; then
  echo "Moving /mnt/rclone.conf to /etc/rclone/rclone.conf..."
  mv /mnt/rclone.conf /etc/rclone/rclone.conf
fi
if [ -e "/etc/rclone/rclone.conf" ]; then
  chmod 600 /etc/rclone/rclone.conf
  chown $USER_NAME:$GROUP_NAME /etc/rclone/rclone.conf
else
  echo "No rclone config, gsync will not mount. Create its 'gsync' remote with:"
  echo "runuser -u $USER_NAME -- rclone --config /etc/rclone/rclone.conf config"
fi
mkdir -p /mnt/rclone/gsync
chmod 755 /mnt/rclone
chown root:root /mnt/rclone
if ! mountpoint -q /mnt/rclone/gsync; then
  chmod 775 /mnt/rclone/gsync
  chown $USER_NAME:$GROUP_NAME /mnt/rclone/gsync
fi
if mountpoint -q /mnt/pve/scratch; then
  mkdir -p /mnt/pve/scratch/rclone
  chmod 700 /mnt/pve/scratch/rclone
  chown $USER_NAME:$GROUP_NAME /mnt/pve/scratch/rclone
fi
cp -f $TMPDIR/apparmor-rclone-gsync /etc/apparmor.d/rclone-gsync
chmod 644 /etc/apparmor.d/rclone-gsync
chown root:root /etc/apparmor.d/rclone-gsync
apparmor_parser -r /etc/apparmor.d/rclone-gsync
cp -f $TMPDIR/rclone-gsync.service /etc/systemd/system/
chmod 644 /etc/systemd/system/rclone-gsync.service
chown root:root /etc/systemd/system/rclone-gsync.service

## APC UPS Configuration
cp -f $TMPDIR/apcupsd.conf /etc/apcupsd/
chmod 644 /etc/apcupsd/apcupsd.conf
chown root:root /etc/apcupsd/apcupsd.conf
cp -f $TMPDIR/apcupsd.service /lib/systemd/system/
chmod 644 /lib/systemd/system/apcupsd.service
chown root:root /lib/systemd/system/apcupsd.service

## SMART Automatic Drive Checking
cp -f $TMPDIR/smartd.conf /etc/
chmod 644 /etc/smartd.conf
chown root:root /etc/smartd.conf

## Sensors Configuration
cp -f $TMPDIR/sensors3.conf /etc/
chmod 644 /etc/sensors3.conf
chown root:root /etc/sensors3.conf

## Less Logging
cp -f $TMPDIR/journald.conf /etc/systemd/
chmod 644 /etc/systemd/journald.conf
chown root:root /etc/systemd/journald.conf

## Mail Configuration
cp -f $TMPDIR/postfix.cf /etc/postfix/main.cf
chown root:root /etc/postfix/main.cf
chmod 644 /etc/postfix/main.cf
cp -f $TMPDIR/sasl_passwd /etc/postfix/
chmod 600 /etc/postfix/sasl_passwd
postmap hash:/etc/postfix/sasl_passwd
postconf compatibility_level=3.6
postfix reload

## Network Bug Fix 'https://forum.proxmox.com/threads/invalid-arp-responses-cause-network-problems.118128/'
cp -f $TMPDIR/99-arp_ignore.conf /etc/sysctl.d/
chmod 644 /etc/sysctl.d/99-arp_ignore.conf
chown root:root /etc/sysctl.d/99-arp_ignore.conf

## Use Virtual Memory Less
cp -f $TMPDIR/90-swappiness.conf /etc/sysctl.d/
chmod 644 /etc/sysctl.d/90-swappiness.conf
chown root:root /etc/sysctl.d/90-swappiness.conf

## Disable Firewall
systemctl disable pve-firewall

## Drives List
cp -f $TMPDIR/drives.txt /usr/lib/
chmod 644 /usr/lib/drives.txt
chown root:root /usr/lib/drives.txt

## ZFS Snapshot Configuration
if [ ! -e "/etc/zfsautosnap.enabled" ]; then
  zfs set com.sun:auto-snapshot=false rpool
  zfs set com.sun:auto-snapshot=false rpool/ROOT
  zfs set com.sun:auto-snapshot=false rpool/data
  zfs set com.sun:auto-snapshot=false tank
  zfs set com.sun:auto-snapshot=true tank/datastore
  ## Disable 15-min Snapshots ###
  zfs set com.sun:auto-snapshot:frequent=false tank/datastore
  rm -f /etc/cron.d/zfs-auto-snapshot
  ###############################
  touch /etc/zfsautosnap.enabled
  echo "Enabling ZFS auto-snapshot..."
else
  echo "ZFS snapshot already enabled."
fi

## Automatic Snapshot Configurations
cp -f $TMPDIR/zfs-snap-daily /etc/cron.daily/zfs-auto-snapshot
chmod +x /etc/cron.daily/zfs-auto-snapshot
chown root:root /etc/cron.daily/zfs-auto-snapshot
cp -f $TMPDIR/zfs-snap-hourly /etc/cron.hourly/zfs-auto-snapshot
chmod +x /etc/cron.hourly/zfs-auto-snapshot
chown root:root /etc/cron.hourly/zfs-auto-snapshot
cp -f $TMPDIR/zfs-snap-monthly /etc/cron.monthly/zfs-auto-snapshot
chmod +x /etc/cron.monthly/zfs-auto-snapshot
chown root:root /etc/cron.monthly/zfs-auto-snapshot
cp -f $TMPDIR/zfs-snap-weekly /etc/cron.weekly/zfs-auto-snapshot
chmod +x /etc/cron.weekly/zfs-auto-snapshot
chown root:root /etc/cron.weekly/zfs-auto-snapshot

## Disable Snapshots
#rm -f /etc/cron.daily/zfs-auto-snapshot
#rm -f /etc/cron.hourly/zfs-auto-snapshot
#rm -f /etc/cron.monthly/zfs-auto-snapshot
#rm -f /etc/cron.weekly/zfs-auto-snapshot

## ZFS Scrub, Trim, and System Report Timers
cp -f $TMPDIR/zfsutils-linux /etc/cron.d/
chmod +x /etc/cron.d/zfsutils-linux
chown root:root /etc/cron.d/zfsutils-linux
rm -f /etc/cron.d/zfsutils-linux.dpkg-dist
rm -f /etc/cron.d/rsnapshot

## Disable Replication Service
systemctl mask pvesr.timer

## Disable Sleep Mode
systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target

## Reload Daemons
systemctl daemon-reload

## Service Configuration
systemctl enable smartmontools
systemctl enable apcupsd
systemctl enable file-monitor.service
systemctl enable --now hourlyjob.timer
systemctl enable --now hourlyjob-sd.service
systemctl enable rclone-gsync.service
systemctl restart rclone-gsync.service

## Restart the file monitor on its new script (its ignore list keeps data files such as
## bkplog.save.txt from being run as commands), unless a backup job holds its lock: a
## restart stops every running job, a backup included. Only the backup jobs' locks are
## checked, which exist only while a job runs; the VMs, Disks, UPS and Status windows'
## status locks (vmstatus.lock, diskstatus.lock, upsstatus.lock, pvestatus.lock) are
## flock files that stay on the RAM disk after use
backupLockHeld="no"
for backupLockPath in /mnt/ramdisk/bkpjob.lock /mnt/ramdisk/pvebackup.lock; do
  if [ -e "$backupLockPath" ]; then
    backupLockHeld="yes"
  fi
done
if [ "$backupLockHeld" == "yes" ]; then
  echo "WARNING: a backup job is running, file-monitor not restarted;"
  echo "run 'systemctl restart file-monitor' once it finishes."
else
  systemctl restart file-monitor.service
fi

## Clean-up
apt-get --yes autoremove
apt-get --yes clean
rm -r $TMPDIR
exit