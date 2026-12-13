#!/bin/bash
###### System Check Script by Ben Provenzano III ##########
###########################################################

echo ""
echo "------------------------ PVE Version ------------------------"
pveversion --verbose

echo ""
echo "------------------------ Network ------------------------"
ip -statistics address
echo ""
cat /proc/net/bonding/bond0

echo ""
echo "------------------------ Top Processes ------------------------"
top -b -n 1  | head -n 15

echo ""
echo "------------------------ Public IP ------------------------"
wget -qO- http://ipecho.net/plain | xargs echo

echo ""
echo "------------------------ VMs / LXCs ------------------------"
/usr/sbin/pct list
echo ""
/usr/sbin/qm list

echo ""
echo "------------------------ Temperatures ------------------------"
/usr/bin/sensors -f coretemp-isa-0000
/usr/bin/sensors -f acpitz-acpi-0
/usr/bin/sensors -f nct6776-isa-0a30

echo "------------------------ Memory Usage ------------------------"
/usr/bin/free -m

echo ""
echo "------------------------ CPU Type ------------------------"
lscpu | grep -i Model
lscpu | grep -i "CPU(s)"
lscpu | grep -i MHz

echo ""
uname -a
hostname

echo ""
uptime

echo ""
exit 0