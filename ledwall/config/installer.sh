#!/bin/sh
## LEDwall Configuration Script

# Import Host name
HOSTNAME=`cat /opt/rpi/config/hostname`
## Set Module Path
BIN=/opt/rpi
# Import Brand name
MODNAME=`cat $BIN/config/module/brand.txt`

if [ ! -e "/opt/rpi/rpi.sh" ]; then
  echo "Core components missing or corrupted."
  echo "Exiting..."
  exit
fi
echo "Starting $MODNAME configuration..."

## Copy Boot Config
mount -o remount,rw /boot/firmware
cp -f $BIN/config/module/config.txt /boot/firmware/
mount -o remount,ro /boot/firmware

## Set LED Type
rm -f /opt/rpi/ledtype.txt
echo "93ringinv" > /opt/rpi/ledtype.txt

## Enable Pixel Menu in Website
sed -i 's/^export const LED_PI = false;$/export const LED_PI = true;/' /var/www/html/core/opts.js
if ! grep -q '^export const LED_PI = true;$' /var/www/html/core/opts.js; then
  echo "Pixel menu not enabled: no LED_PI line in /var/www/html/core/opts.js"
fi

## Custom Node API
cp -f $BIN/config/module/custom.js /opt/nodeapi/
chmod 644 /opt/nodeapi/custom.js
chown www-data:www-data /opt/nodeapi/custom.js

exit
