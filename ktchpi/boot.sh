#!/bin/bash
##################################################
## Kitchen Pi boot script by Ben Provenzano III ##
##################################################

## LED Controller
LEDTYPE=`cat /opt/rpi/ledtype.txt`
systemctl set-environment rpi_ledoutput=fadecandy ## through fcserver
systemctl set-environment rpi_ledtype=$LEDTYPE
systemctl restart rpi-fcserver
systemctl restart rpi-pixelserver

## Network Watchdog
systemctl restart rpi-netwatchdog

exit
