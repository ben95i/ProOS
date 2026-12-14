#!/bin/bash
#
# Watches ramPath for .txt trigger files and dispatches apicmds.sh.
#
#  - events are read sequentially from a single inotifywait stream
#  - each command is spawned in parallel (background job)
#  - each command's output goes to a file in store/ or to the journal,
#    picked by its row in outputRoutes; a trigger with no row is not run,
#    so a command can never empty a data file named as it is
#  - a file is emptied before each run (replace) unless its row has the
#    append flag; commands sharing a replace file run one at a time
#  - each trigger file is claimed atomically, so it fires exactly once
#  - only ramPath itself is watched: everything that is not a trigger lives
#    in one of its folders, so no data file is ever taken for a command
#

ramPath="/mnt/ramdisk"
spoolPath="$ramPath/spool"       # claimed trigger files live here
storePath="$ramPath/store"       # data files: saved state, every command's output
locksPath="$ramPath/locks"       # lock files
apiCmdsPath="/usr/bin/apicmds.sh"
maxJobs=4                        # safety valve against a flood of triggers

## ---------------------------------------------------------------
## RAM disk layout
## ---------------------------------------------------------------
## ramPath holds only the trigger files (<command>.txt). Everything else
## lives in a folder of its own, which inotifywait does not watch:
## Every file in them is named <name>.txt; the folder says what it is.
##   store/   data files: the website's saved state (bookmarks, lists,
##            lists-pwd), every command's output (regions.txt and the
##            logs below), the backup wizard's bkpstatus / bkplog /
##            bkpworker / bkpcancel, the VMs window's vmstatus /
##            vmjob-<id>, the Disks, UPS and Status windows' status,
##            the bkppwd and fusearch passfiles
##   locks/   the host scripts' locks (bkpjob, pvebackup, vmstatus,
##            diskstatus, upsstatus, pvestatus) and the website's edit locks
##            (bookmarks, lists)
##   tmp/     files a script writes before renaming them into store/, and
##            its scratch files and folders
## The website reads and writes only store/ and its own edit locks in
## locks/ (/api/read, /api/write).
##   spool/   claimed triggers (see the claim below)

## ---------------------------------------------------------------
## output routing
## ---------------------------------------------------------------
## Every command's output (stdout and stderr) goes where its row below
## says: a file in store/, which the website reads through
## /api/read?file=<file name without .txt>, or, for output only a person
## reads, the journal (journalctl -t <identifier>). A command with no row is not
## run: its trigger is deleted and logged to the journal. store/ holds the
## data files too (bookmarks.txt, lists.txt, the status files), so a
## trigger named as one of them (lists.txt) must never write there.
## A new command needs a row, a file of its own being <command>.txt.
##
## Rows: "<command glob>|<file name or journal identifier>|<mode>", the
## first match wins.
##   replace  the file is emptied before the command runs, so it holds
##            only the newest run; commands sharing the file wait for
##            each other and run one at a time (the default)
##   append   the output is added to the end, with no emptying and no
##            waiting
##   journal  the output goes to the journal under the row's identifier,
##            stdout at notice and stderr at warning (systemd-cat), with no
##            file and no waiting; such a command prints only what a
##            person needs: its errors, and a job's steps and outcome
## In replace mode a run's output sits between two marker lines, by which
## the website's /api/svrcmd (shared/nodeapi/svrcmd.js) knows the run it
## asked for has begun and ended:
##   @START|<command>|<epoch ms>
##   @END|<command>|<exit code>|<epoch ms>
## The website's Server window (shared/html/server.js, ARCHIVE_OUTPUT_FILE)
## names the same shared file for the Archive's commands below.
outputRoutes=(
    ## the Archive's attach and detach share one file, one at a time
    "mnt_arch_region|regions.txt|replace"
    "unmnt_arch_region|regions.txt|replace"
    ## the backup wizard: each job begins its log afresh itself
    ## (tank-backup.sh), and a refusal or a cancel must reach the running
    ## job's log at once, so it is never emptied or waited on here
    "bkp_*|bkplog.txt|append"
    ## the VMs window: its status runs every few seconds while the window is
    ## open and prints only errors, and each guest's job runs in its own unit
    ## (vm-control.sh), logging under the same identifier, so none of them
    ## waits on another here
    "vm_*|vm-control|journal"
    ## the Disks window: its status takes its own lock (disk-status.sh) and
    ## prints only errors
    "disks_*|disk-status|journal"
    ## the UPS window: its status takes its own lock (ups-status.sh) and
    ## prints only errors
    "ups_*|ups-status|journal"
    ## the Status window: its status takes its own lock (pve-status.sh) and
    ## prints only errors
    "pve_*|pve-status|journal"
)

## Prints the output file name (in store/), or journal identifier, and mode
## for a command, from its row in outputRoutes; answers 1, printing nothing,
## when it has none.
## Usage: ROUTE_OUTPUT <command>
##   e.g. ROUTE_OUTPUT mnt_arch_region -> regions.txt|replace
##        ROUTE_OUTPUT vm_status       -> vm-control|journal
##        ROUTE_OUTPUT lists           -> (nothing, answers 1)
ROUTE_OUTPUT() {
    local commandName="$1"
    local outputRoute
    local routePattern
    local routeFile
    local routeMode
    for outputRoute in "${outputRoutes[@]}"; do
        IFS='|' read -r routePattern routeFile routeMode <<< "$outputRoute"
        # unquoted on the right so globs are honoured
        if [[ "$commandName" == $routePattern ]]; then
            printf '%s|%s\n' "$routeFile" "$routeMode"
            return 0
        fi
    done
    return 1
}

## ---------------------------------------------------------------
## ownership / permissions
## ---------------------------------------------------------------
## The LXC that shares this ramdisk now runs as tank:shared too, so
## group access is sufficient for every writer and no continuous
## enforcement is needed.
##
## Group ownership is handled by the mount itself: fstab mounts the
## tmpfs uid=tank,gid=shared,mode=2775, and the setgid bit means every
## file and directory created under it inherits gid=shared regardless
## of who creates it.
##
## The owner is not inherited -- a new file always belongs to the uid
## that created it, and everything here creates it as root. So both
## the owner and the mode still have to be asserted; only the group
## comes for free.
outputOwner="tank:shared"
outputMode="0644"

## Creates an output file when it is missing and sets its owner and mode.
## Mode lives on the inode, so emptying and appending keep it.
## Usage: ENSURE_OUTPUT <path>   e.g. ENSURE_OUTPUT /mnt/ramdisk/store/regions.txt
ENSURE_OUTPUT() {
    local outputPath="$1"
    : >> "$outputPath"                          # create if missing, else no-op
    chown "$outputOwner" "$outputPath" 2>/dev/null
    chmod "$outputMode"  "$outputPath" 2>/dev/null
}

## ---------------------------------------------------------------
## setup
## ---------------------------------------------------------------
## 0002 keeps group write on anything root creates in the tree; the
## other-write bit is no longer needed now that the container shares
## the tank:shared identity.
umask 0002
## Fallback only: the fstab entry already sets this
## at mount time. It matters if the tmpfs ever comes up with the old
## uid=0 options -- one syscall, and the setgid bit does the rest.
chown "$outputOwner" "$ramPath" 2>/dev/null
chmod 2775           "$ramPath" 2>/dev/null
## The folders (spool/, store/, locks/, tmp/) are made, tank:shared and
## setgid, by file-monitor.service's ExecStartPre before this starts.

## clean up any triggers left over from an unclean shutdown.
## The backup jobs' locks too: KillMode=control-group means no job
## survives a service stop, so such a lock present at startup is by
## definition stale, and so are the backup job's worker PID and cancel
## flag. The status locks are flock files, released when their holder
## ends, and the website's edit locks are its own, so both stay. A backup
## passphrase no job read is shredded.
rm -f "$spoolPath"/* "$locksPath/bkpjob.txt" "$locksPath/pvebackup.txt" \
    "$storePath/bkpworker.txt" "$storePath/bkpcancel.txt" 2>/dev/null
if [ -e "$storePath/bkppwd.txt" ]; then
    shred -n 2 -z -u "$storePath/bkppwd.txt" 2>/dev/null || rm -f "$storePath/bkppwd.txt"
fi

## On service stop, takes the whole process group down with us.
## Usage: trap SHUTDOWN TERM INT
SHUTDOWN() {
    trap - TERM INT
    kill -- -$$ 2>/dev/null
    exit 0
}
trap SHUTDOWN TERM INT

## ---------------------------------------------------------------
## dispatcher
## ---------------------------------------------------------------
## Runs one claimed command into its output file or the journal
## (ROUTE_OUTPUT), then deletes the claim; a command with no route is only
## logged. Run in the background, one per trigger.
## Usage: DISPATCH <command> <claimed trigger path>
##   e.g. DISPATCH mnt_arch_region /mnt/ramdisk/spool/812.1764340000.mnt_arch_region.txt
DISPATCH() {
    local commandName="$1"
    local claimPath="$2"
    local outputRoute
    local outputFile
    local routeMode
    local outputPath
    local lockFd
    local startTime
    local commandCode
    local endTime

    if ! outputRoute=$(ROUTE_OUTPUT "$commandName"); then
        echo "file-monitor: no output route for '$commandName', not run" >&2
        rm -f "$claimPath"
        return 0
    fi
    IFS='|' read -r outputFile routeMode <<< "$outputRoute"
    if [ "$routeMode" == "journal" ]; then
        ## the row's second field names the journal identifier, not a file
        systemd-cat --identifier="$outputFile" --priority=notice --stderr-priority=warning \
            "$apiCmdsPath" "$commandName" "$ramPath"
        rm -f "$claimPath"
        return 0
    fi
    outputPath="$storePath/$outputFile"
    ENSURE_OUTPUT "$outputPath"

    # O_APPEND: every write is positioned at EOF by the kernel, so
    # parallel append commands cannot overwrite each other's output, and
    # emptying the file does not strand a writer still holding it.
    # stdbuf -oL keeps whole lines together.
    if [ "$routeMode" == "append" ]; then
        stdbuf -oL -eL "$apiCmdsPath" "$commandName" "$ramPath" >> "$outputPath" 2>&1
    else
        ## Holds a lock on the output file while the command runs, so a
        ## second command for the same file waits instead of emptying it
        ## mid-run. The command gets the lock's descriptor closed
        ## ({lockFd}>&-): a VM, container or FUSE mount it starts keeps
        ## running after it, and must not keep holding the lock.
        exec {lockFd}>>"$outputPath"
        flock "$lockFd"
        : > "$outputPath"
        startTime=$(date +%s%3N)
        printf '@START|%s|%s\n' "$commandName" "$startTime" >> "$outputPath"
        stdbuf -oL -eL "$apiCmdsPath" "$commandName" "$ramPath" >> "$outputPath" 2>&1 {lockFd}>&-
        commandCode=$?
        endTime=$(date +%s%3N)
        printf '@END|%s|%s|%s\n' "$commandName" "$commandCode" "$endTime" >> "$outputPath"
        exec {lockFd}>&-
    fi

    rm -f "$claimPath"
}

## ---------------------------------------------------------------
## monitor
## ---------------------------------------------------------------
# close_write  -> file is fully written and closed (never a partial read)
# moved_to     -> file dropped in via mv/rename
# NOTE: 'create' is deliberately NOT watched. create + close_write both
# fire for a normal write and would trigger the same file twice.
## The event stream is the watcher PLUS a one-time catch-up scan.
## inotify only reports events that happen while watching, so any
## trigger dropped while the service was down (boot, RestartSec
## window) would otherwise sit in the ramdisk forever. The scan runs
## AFTER the watch is established; if the scan and a live event both
## report the same file, the atomic mv -n claim below de-duplicates.
{
    inotifywait -m -q --format '%f' \
        -e close_write -e moved_to "$ramPath" &
    watcherPid=$!
    sleep 1     # give inotifywait time to establish its watch
    for existingPath in "$ramPath"/*.txt; do
        if [ -e "$existingPath" ]; then
            printf '%s\n' "${existingPath##*/}"
        fi
    done
    wait "$watcherPid"
} |
while IFS= read -r fileName; do

    ## only act on .txt triggers, skip dotfiles/editor temp files
    ## NOTE: the dotfile pattern MUST come before *.txt -- case takes
    ## the first match, so '.hidden.txt' would otherwise dispatch.
    case "$fileName" in
        .*|*~) continue ;;
        *.txt) ;;
            *) continue ;;
    esac

    commandName="${fileName%.*}"
    if [ -z "$commandName" ]; then
        continue
    fi

    ## ---- atomic claim -----------------------------------------
    ## mv within the same filesystem is atomic. If it succeeds we own
    ## this event; if it fails the file is already gone (duplicate
    ## event, or someone else removed it) and we skip it.
    ## This both de-duplicates and removes the trigger in one step.
    claimPath="$spoolPath/$$.$(date +%s%N).$fileName"
    mv -n -- "$ramPath/$fileName" "$claimPath" 2>/dev/null || continue
    if [ ! -e "$claimPath" ]; then
        continue
    fi

    ## ---- throttle ---------------------------------------------
    while [ "$(jobs -rp | wc -l)" -ge "$maxJobs" ]; do
        wait -n 2>/dev/null || sleep 0.2
    done

    ## ---- run detached, in parallel ----------------------------
    DISPATCH "$commandName" "$claimPath" &

done

## Reaching this point means the inotifywait stream ended, which is
## always abnormal for a monitor. Exit nonzero so systemd restarts us
## (belt-and-braces alongside Restart=always in the unit).
exit 1
