#!/bin/bash
## ProOS for RPi, Bootup Script by Ben Provenzano III
#### Ran by proinit.service on boot after network startup ####

### Set CPU clock speed scaling
echo "schedutil" > /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor

### Website RAM folder: its store/ holds each Wi-Fi selector command's output file (the node API's controller.js)
mkdir -p /var/www/html/ram/store
chown www-data:www-data /var/www/html/ram /var/www/html/ram/store

### Start network configuration website / automation API
systemctl --no-block start nodeapi.service
systemctl --no-block start lighttpd.service

## Console On Display
systemctl --no-block start getty@tty1.service

exit