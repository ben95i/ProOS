#!/bin/bash
alias ll='ls -la'
alias mgmt='ssh ben@mgmt -i /home/ben/.ssh/mgmt_ben.rsa'
alias esp='source "/home/ben/.espressif/tools/activate_idf_v6.0.1.sh"; echo "switch to the projects directory, and then run:"; echo "idf.py -p /dev/ttyUSB0 flash"'

## Stop here unless this is an interactive shell in a terminal, so programs that
## load this file in the background (Claude, scripts, scp) never get the prompt.
## Aliases above this line load in every shell.
if [[ $- != *i* ]] || [ ! -t 0 ] || [ ! -t 1 ]; then
    return 0
fi

SPINNER=("|" "/" "-" "\\")
echo "Press ENTER or SPACE for a local shell, or ANY other key to connect to the server."
RUN_MGMT=false
LOOPS=50
for (( I=LOOPS; I>=1; I-- )); do
    SEC=$(( (I + 9) / 10 ))
    SPIN_IDX=$(( (LOOPS - I) % 4 ))
    SPIN_CHAR=${SPINNER[$SPIN_IDX]}
    printf "\rOpening local shell in%2d seconds... %s " "$SEC" "$SPIN_CHAR"
    # IFS is empty so read keeps a space instead of stripping it; Enter reads as an empty KEY
    if IFS= read -r -t 0.1 -n 1 -s KEY; then
        if [ -n "$KEY" ] && [ "$KEY" != " " ]; then
            RUN_MGMT=true
        fi
        break
    fi
done
if [ "$RUN_MGMT" = true ]; then
   printf "\rConnecting to server...\e[K\n"
    mgmt
else
    printf "\rOpening local shell...\e[K\n"
    timeout 30 bash -c fastfetch
fi
