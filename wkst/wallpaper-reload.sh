#!/bin/bash
## Wallpaper reload: restarts Plasma's wallpaper slideshow once its folders are reachable
## Installed as /opt/scripts/wallpaper-reload.sh, started at login by wallpaper-reload.desktop.
## At login Plasma loads the slideshow before autofs has the files server's share
## mounted, finds the folder empty and keeps the built-in wallpaper, never trying again.
## This waits for every slideshow folder to list, then switches each slideshow desktop
## to the plain image plugin and back, which makes Plasma read the folders again.

appletsConfig="$HOME/.config/plasma-org.kde.plasma.desktop-appletsrc"
slideshowPlugin="org.kde.slideshow"
imagePlugin="org.kde.image"
waitLimitSeconds=600
retrySeconds=3
listTimeoutSeconds=8
switchPauseSeconds=1

## Prints each folder the slideshow is set to, one per line, from SlidePaths in the Plasma config
## e.g. SlidePaths=/mnt/SMB/Data/Wallpapers,/mnt/SMB/Data/More -> two lines
GET_SLIDE_PATHS() {
    if [ ! -f "$appletsConfig" ]; then
        return
    fi
    grep -h "^SlidePaths=" "$appletsConfig" | cut -d= -f2- | tr ',' '\n' | sed 's|^file://||' | sort -u
}

## Exits 0 once folder $1 lists at least one entry, giving up after waitLimitSeconds
## Listing it is what makes autofs mount the share, so this also triggers the mount
## e.g. WAIT_FOR_FOLDER /mnt/SMB/Data/Wallpapers
WAIT_FOR_FOLDER() {
    local folderPath="$1"
    local elapsedSeconds=0
    local firstEntry
    while (( elapsedSeconds < waitLimitSeconds )); do
        firstEntry="$(timeout "$listTimeoutSeconds" ls -A "$folderPath" 2>/dev/null | head -n 1)"
        if [ -n "$firstEntry" ]; then
            return 0
        fi
        sleep "$retrySeconds"
        elapsedSeconds=$(( elapsedSeconds + retrySeconds + 1 ))
    done
    return 1
}

## Exits 0 once plasmashell answers on the session bus, giving up after waitLimitSeconds
WAIT_FOR_PLASMASHELL() {
    local elapsedSeconds=0
    while (( elapsedSeconds < waitLimitSeconds )); do
        if busctl --user status org.kde.plasmashell > /dev/null 2>&1; then
            return 0
        fi
        sleep "$retrySeconds"
        elapsedSeconds=$(( elapsedSeconds + retrySeconds ))
    done
    return 1
}

## Runs the Plasma script $1 inside plasmashell
## e.g. RUN_PLASMA_SCRIPT "print(desktops().length)"
RUN_PLASMA_SCRIPT() {
    local plasmaScript="$1"
    busctl --user call org.kde.plasmashell /PlasmaShell org.kde.PlasmaShell evaluateScript s "$plasmaScript" > /dev/null
}

## Sets every desktop whose wallpaper is plugin $1 to plugin $2
## e.g. SWITCH_WALLPAPER_PLUGIN org.kde.slideshow org.kde.image
SWITCH_WALLPAPER_PLUGIN() {
    local fromPlugin="$1"
    local toPlugin="$2"
    RUN_PLASMA_SCRIPT "
        var allDesktops = desktops();
        for (var index = 0; index < allDesktops.length; index++) {
            if (allDesktops[index].wallpaperPlugin == '$fromPlugin') {
                allDesktops[index].wallpaperPlugin = '$toPlugin';
            }
        }"
}

## Main
mapfile -t slidePaths < <(GET_SLIDE_PATHS)
if (( ${#slidePaths[@]} == 0 )); then
    echo "No slideshow folders in $appletsConfig, nothing to reload"
    exit 0
fi

for slidePath in "${slidePaths[@]}"; do
    if ! WAIT_FOR_FOLDER "$slidePath"; then
        echo "$slidePath did not appear within $waitLimitSeconds s, reloading anyway"
    fi
done

if ! WAIT_FOR_PLASMASHELL; then
    echo "plasmashell did not appear within $waitLimitSeconds s"
    exit 1
fi

## The two switches are separate calls with a pause so Plasma applies the first before the second
SWITCH_WALLPAPER_PLUGIN "$slideshowPlugin" "$imagePlugin"
sleep "$switchPauseSeconds"
SWITCH_WALLPAPER_PLUGIN "$imagePlugin" "$slideshowPlugin"
echo "Slideshow reloaded from ${slidePaths[*]}"
