#!/bin/bash
### Turns the display on after a boot or a suspend (display-wake.service)
### by Ben Provenzano III

## A display that was off, or that the graphics card has only just woken, may take the
## command and ignore it, or not answer at all, so it is sent again until the display
## has said twice in a row that it is on, or the time is up.
timeLimit=60
retryDelay=2
readsNeeded=2

## Longest one ddcutil run may take
runLimit=10

## Sends the display's power on command. --skip-ddc-checks sends it even to a display that
## does not answer ddcutil's own test first, as one turned off by its button may not.
function TURN_ON {
  timeout $runLimit /usr/bin/ddcutil --skip-ddc-checks --noverify setvcp D6 1 > /dev/null 2>&1
}

## Succeeds when the display says it is on: "VCP D6 SNC x01"
function IS_ON {
  local powerReply
  powerReply=$(timeout $runLimit /usr/bin/ddcutil --terse getvcp D6 2> /dev/null)
  [[ "$powerReply" =~ ^VCP\ D6\ [A-Z]+\ x01 ]]
}

readsInARow=0
while [ $SECONDS -lt $timeLimit ]; do
  TURN_ON
  sleep $retryDelay
  if IS_ON; then
    readsInARow=$((readsInARow + 1))
  else
    readsInARow=0
  fi
  if [ $readsInARow -ge $readsNeeded ]; then
    echo "display on after $SECONDS s"
    exit 0
  fi
done

echo "display did not say it is on within $timeLimit s"
exit 1
