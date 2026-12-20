# ProOS

ProOS is a self-hosted home automation and home server platform by Ben Provenzano III. It holds the configuration, firmware and code for every machine on the home network, from a Proxmox server down to a Pico W lamp controller, and one web app, **Automate**, controls all of it from a phone or browser.

The system has three layers. At the centre is one Proxmox server, which routes the network and runs storage, media, backups and the Automate web app in containers and VMs. Around the apartment, Raspberry Pis each take one role, such as a LED display, an audio receiver, a camera or a serial bridge. Below them, Pico W and Arduino microcontrollers switch the lamps, amps, outlets and bed. A button press in Automate goes to its API on the server, which calls the Pi or microcontroller that owns the device, so the browser never talks to the hardware directly. Every machine is defined entirely by its folder in this repo and is rebuilt over the network from a stock OS install, so any host can be replaced from scratch.

### Features

- **Automate web app.** One page that drives the apartment room by room: lamps and dimmers, ceiling lights, TVs, PCs (wake-on-LAN, sleep, power relays), the stereo amps' power, inputs, volume and subwoofers, the motorised bed and its LED strip, and the bathroom's motion-sensing light. Also live room status, scenes (room, lights, all on / off), temperature and humidity, weather, bookmarks, encrypted shared lists, photo and video upload, a live doorway camera, a live LAN scanner that checks the tracked hosts for SSH and ping, a Disks window showing the server's pools, drives, SMART data and snapshots, a UPS window showing the battery backup's state and readings, a Status window showing the Proxmox host's CPU, memory, fans, temperatures, network and uptime, and an About window showing the device's OS, CPU, memory and uptime.
- **LED pixels.** Pis drive LED walls, grids and strips through Fadecandy or WS2812 directly, with C++ effects (text scroll, spectrum, maze, noise, orbits and more), video playback on the pixels, shuffle, and per-host brightness and animation speed (slowed down from real speed with every change of picture faded in, so slow motion stays smooth), kept in sync from one control.
- **Raspberry Pi modules.** A shared Pi base plus one small module per Pi: AirPlay and Bluetooth audio receivers, LED hosts, IR and motion-recording cameras with cloud upload, and the bedroom hub's serial bridge. Each Pi runs a read-only root filesystem so it survives losing power, recovers its own Wi-Fi, falls back to a setup hotspot, and compiles its C/C++ programs on install.
- **Microcontroller firmware.** Pico W lamp and light controllers and an HVAC thermostat (SmartThermo) with their own HTTP API, and Arduino/AVR boards for the bedroom hub, bed motor, switched outlets, the integrated amp and an IR remote hub.
- **Home server.** A Proxmox host running the services as containers and VMs: the router, SMB file shares (including one for vintage clients), an AFP server for classic Macs, Jellyfin with automatic MP3 mirroring, a UniFi controller, and a sandboxed desktop with a VPN kill switch. ZFS mirrored storage with automatic snapshots, rsync backups to encrypted external pools, an encrypted Archive share attached on demand, UPS monitoring, and backups of every VM and container, all triggered from the website.
- **One-command deployment.** `login.sh` deploys any host from this repo over SSH, with one passphrase prompt per terminal session for all keys.

The Automate website (`www/html`, `www/nodeapi`) has its own full reference, [`www/CLAUDE.md`](www/CLAUDE.md), imported at the end of this file.

## The system at a glance

One Proxmox server (`pve`) runs the network's services as LXC containers and KVM VMs. Raspberry Pis around the apartment each run one "module" (LEDs, cameras, audio), and small microcontrollers (Pico W, Arduino) drive lamps, amps and the bed. The Automate website, served from the `automate` container, is the remote control for all of it.

```
                    browser / phone
                          │  https://automate.home
                          ▼
  ┌─────────────────────────── pve (Proxmox, 192.168.1.8) ──────────────────────────┐
  │  automate LXC 106 ── lighttpd → node API ──┬─ HTTP → Pis (port 80 /api)          │
  │      /var/www/html/ram  ═══ bind ═══╗      ├─ HTTP → Pico W lamps (port 4000)    │
  │                                     ║      └─ LED hosts (opts.json)              │
  │  host tmpfs /mnt/ramdisk ◄══════════╝                                            │
  │      ▲ file-monitor.sh → apicmds.sh (backups, Archive, start/stop VMs)           │
  │  files LXC 101 (SMB) · mgmt LXC 102 · legacy LXC 104 · media LXC 108             │
  │  router VM 100 · appletalk VM 103 · xana VM 105 · unifi VM 107                   │
  │  ZFS: rpool (boot) · tank/datastore (data, mirrored) · scratch SSD · ext. backups │
  └──────────────────────────────────────────────────────────────────────────────────┘
       Pis: brpi · ledwall · ledgrid · ktchpi · doorway · homepi · btpi · lrpi
       Microcontrollers: BathroomLight, LivingRoomLamp, SmartThermo (Pico W) · Bedroom hub, amp, IR hub (AVR)
```

## Folder map

Every top-level folder is one of four kinds. `login.sh` tells them apart by the marker file in the folder: `lxc.conf`, `qemu.conf` or `pc.conf` means a server ("nonpi"), anything else is a Pi module.

| Kind | Folders | Layout | Deployed by |
| --- | --- | --- | --- |
| Pi base | `rpi/` | Programs, `config/` (installer, systemd units, system configs), `effects/` (LED programs) | Copied to every Pi first, to `/opt/rpi` |
| Pi module | `brpi` `btpi` `doorway` `homepi` `ktchpi` `ledgrid` `ledwall` `lrpi` | `boot.sh`, `config/` (`installer.sh`, `brand.txt`, `config.txt`, other configs), extra programs or firmware | Overlaid onto `/opt/rpi` after the base, with `config/` sent to `/opt/rpi/config/module/` |
| Server (LXC / VM / PC) | `automate` `files` `legacy` `media` `mgmt` (LXC); `appletalk` `xana` (VM); `pve` (the Proxmox host); `brpc` (a physical PC) | `config/installer.sh` plus the files it installs; `lxc.conf` / `qemu.conf` / `pc.conf` marker | Tarred to `/tmp/config` and `installer.sh` run |
| Not deployed | `www/` (Automate site, deployed with `automate` and every Pi, apart from its design mock-ups in `www/mockups/`), `wkst/` (this workstation, `install.sh` run by hand), `router/` and `unifi/` (only their VM backups, written by the backup wizard's VM backup), `kexts/` (Mac OS X 10.4 kexts for the Dell Latitude D620 at 192.168.1.125, including the BCM5752 Ethernet driver; documented in `kexts/d630/README.md`) | | |

`login.sh` refuses `rpi`, `wkst`, `www`, `sources`, `login`, `logon` and `.ssh` as host names.

## Network and hosts

DNS domain `home`, LAN 192.168.1.0/24, gateway and DNS the router at 192.168.1.1. Addresses known from the code:

| Host | Kind | Address | What it is |
| --- | --- | --- | --- |
| `router` | VM 100 | 192.168.1.1 | The router, with two NICs passed through over PCIe (`hostpci0/1`); login is `admin@router`, not root. Configs in `pve/network/` (pfSense, EdgeRouter, UniFi backups) |
| `files` | LXC 101 | .4 | Samba file server (SMB2+): shares Data, Media, Scratch, Cameras, Games and MP3s, and, hidden from browsing, GSync (Google Drive, mounted on `pve`), Archive (the gocryptfs Archive, an empty folder until attached), RAM (the host's RAM disk), Snapshots (the datastore's ZFS snapshots, read-only) and External (the attached backup pools, read-only). GSync and Archive come in as `lxc.mount.entry` rbinds of `/mnt/rclone` and `/mnt/fusemnts`, so a mount `pve` makes later shows inside. SFTP for `ben`, chrooted to `/home/ben` (`DB`, `Projects`) |
| `mgmt` | LXC 102 | .7 | Management box: holds the SSH keys (`mgmt/keys/`, git-ignored) and runs `login.sh`; mounts the Projects share read-only at `/mnt/Projects` |
| `pve` | Proxmox host | .8 | Hypervisor; 4 NICs bonded 802.3ad into `vmbr0` |
| `appletalk` | VM 103 | | Netatalk 4 AFP server (built from `netatalk-4.4.3.tar.xz`) for vintage Macs, over AppleTalk (DDP) and TCP; started at boot by `afp-start.service` |
| `legacy` | LXC 104 | .19 | Samba with `LANMAN1` minimum protocol, for old clients; started and stopped, like every guest, from the website's VMs window (see *VMs window jobs*) |
| `xana` | VM 105 | | Debian desktop over TigerVNC: Firefox in Firejail, Transmission behind a PIA WireGuard tunnel with kill switch and watchdog, retro themes |
| `automate` | LXC 106 | .16 | The Automate website and node API |
| `unifi` | VM 107 | | UniFi network controller |
| `media` | LXC 108 | .11 | Jellyfin, plus `mp3sync` (C++, `mp3sync.cpp`): watches the music library with inotify and mirrors it as MP3s into the MP3s share |
| `brpc` | PC | .17 | Bedroom Lenovo ThinkCentre: its own lighttpd + node API (`brpc/config/nodeapi/controller.js`), whose one route, `GET /api/pc/sleep`, lets Automate suspend it (`sudo systemctl suspend`); woken by wake-on-LAN |
| `brpi` | Pi | .15 | Bedroom Pi (wired, Wi-Fi off): AirPlay, serial bridge to the bedroom hub and the amp, relax sounds |
| `ledwall` | Pi | .12 (`lrxmit` in the API) | LEDwall: the 93-pixel LED ring (Fadecandy) and the living room's command host. Its `custom.js` serves the living room stereo's codes over serial on `/dev/ttyAMA0` (`/api/serial/stereo`), the white LED, the front button and the desktop PC power relay (`/api/pc-power/press`) |
| `ledgrid` | Pi Zero | | WS2812 grid driven directly from GPIO (`pixelserver ws281x`) |
| `ktchpi` | Pi | .22 | Kitchen Pi (formerly `ledstrip`): 3×60 LED strips (Fadecandy), "Kitchen" in `ledHosts` in `www/nodeapi/opts.json` |
| `doorway` | Pi | | IMX462 IR camera: `rtspcam` (RTSP on :8554/cam), `minimotion` recorder, `ldrdetect` day/night; clips go to the files server's Cameras and GSync (Google Drive) shares at once, over autofs; a clip neither share took is kept instead on a 2 GiB ext4 partition at the end of the SD card (label `camfallback`, `fallback_dir = /mnt/fallback/minimotion`), made once by `rpi/fallbackpart.sh` from the doorway installer when that space is free (marker `/etc/fallbackpart.enabled`) and repaired and mounted by `boot.sh`; `camcleanup.sh` keeps `GSync/Cameras/Doorway` under 14.5 GB and the fallback folder under 1.9 GB with its own 0.5 GB reserve, oldest first (settings in `doorway/config/camcleanup.conf`) |
| `homepi` | Pi | | Family-home camera hub: `motion` with two cameras, uploads via rclone; `camcleanup.sh` keeps the flash drive and Google Drive camera folders under their limits (settings in `homepi/config/camcleanup.conf`) |
| `btpi` · `lrpi` | Pi | | Audio receivers: AirPlay (shairport-sync) and Bluetooth (BlueALSA) into a stereo; `btpi` adds Bluetooth to a vintage stereo, `lrpi` (formerly `stereo`) is the living room's, branded "Living Room" |
| `desk` | PC | .14 | Living room desktop, pinged by `wkststate` |
| `lrmlamp1` · `bthrlight1` | Pico W | .18 · .21 | Living room lamp, bathroom light (firmware in `pico/`) |
| `lrthermo1` | Pico W | .3 | SmartThermo, the living room's HVAC thermostat (firmware in `pico/SmartThermo/`) |
| `wkst` | Workstation | | This machine: mounts the `files` SMB shares as `/mnt/SMB/<share>` with an autofs indirect map (`auto.files`) and its SFTP mount on `/mnt/SFTP` with a direct map (`auto.sftp`), both listed in `files.autofs`, detached while `files` is down by `share-watchdog.sh` (so this repo, `/mnt/SFTP/Projects/ProOS` or `/mnt/SMB/Data/Projects/ProOS`, is on the Data share). The shares on mounts `pve` attaches and detaches (Archive, GSync, Snapshots, External) are mounted with `noserverino`, so a remount on the server does not leave them failing with "Stale file handle". Every share is mounted with `nohandlecache`, so a file another client or the server adds shows at once rather than minutes later, and stays mounted once mounted (`--timeout=0`), as Dolphin showing a folder does not keep it busy and an idle timeout unmounted it from under Dolphin. Not a direct map on `/mnt/<share>`: that stacks each share on an autofs mount at the same path, and KDE's trash takes the share for the autofs mount and refuses to trash on it |

The LED host list (`ledHosts` in `www/nodeapi/opts.json`) is the living list of LED hosts the website talks to; the other device addresses are in `DEVICE_ADDRESSES` in `www/nodeapi/rooms.js`.

## Deployment: `login.sh`

`login.sh` runs on `mgmt`, where the repo is at `/mnt/Projects/ProOS` (its `ROOTDIR`), and needs `/opt/deploy` as a scratch folder. A host's key (`mgmt/keys/<host>.rsa` for servers, `rpi.rsa` for all Pis) has a passphrase when the host's folder holds an empty `ssh.pwd` marker file (`<host>/ssh.pwd`; for the Pi key, `rpi/ssh.pwd` or any Pi module's); all marked keys share one passphrase. Marked keys go through one `ssh-agent` per terminal session (keyed by the calling shell's PID, socket under `$XDG_RUNTIME_DIR/ssh-agents/`, or `/dev/shm/proos-<uid>/` without it): the first marked login in a terminal adds every marked key in one `ssh-add` call, so a single `Enter passphrase:` prompt unlocks them all (the script is its own `SSH_ASKPASS` prompter, run through bash by a two-line `askpass` wrapper it writes into the session folder, so no key path is shown; Enter skips a key for the rest of the session), and later runs reuse the agent. Unmarked keys are used straight from the file. Each connection uses `-o IdentitiesOnly=yes -i` with the host's key (its public key taken from the agent when unlocked), so ssh never offers the other loaded keys. The agent is removed by `login clearkeys`, by the `EXIT` trap in `mgmt/config/profile_ben`, when its shell is gone, or after 8 h; the passphrase itself is never stored. It checks port 22 with `nc`, then:

| Command | Does |
| --- | --- |
| `login <host>` | SSH shell as root (`admin` for `router`) |
| `login <host> sync` | Deploy: server → `DEPLOY_SERVER`, Pi → `DEPLOY_PI` |
| `login <pi> reset` | Deploy a Pi after deleting `/etc/rpi-conf.done`, so the installer's first-run phase runs again |
| `login <module> init <host>` | Deploy module `<module>` onto the Pi currently reachable as `<host>` (renames it to `<module>`) |
| `login <host> update` | Updates the host's packages: `apt-get update; apt-get upgrade` on a server, `rpi update` on a Pi. Given a host list (`login pve,files,automate update`), every host updates at once in its own tile |
| `login <host> reboot` | Reboots a server or a Pi after a 3 s Ctrl+C countdown (a Pi keeps its read-only or read-write mode); `login files,legacy reboot` reboots each in its own tile |
| `login <pi> <cmd>` | Runs `rpi <cmd>` on the Pi (see `rpi/rpi.sh`) |
| `login <host1>,<host2>,… [<cmd>]` | Opens one tmux tile per host (a new window when already inside tmux), each running `login <host> [<cmd>]` with the same `<cmd>` (not `init`). The keys are unlocked once before the tiles open and the tiles share that terminal's agent (`PROOS_AGENT_DIR`); each tile waits for a key before it closes. `mgmt` installs `/etc/tmux.conf` with `mouse on`, so a click selects a tile |
| `login clearkeys` | Forget this terminal's unlocked keys (stops its agent) |
| `login cmds` · `login rmtmp` | Command cheat sheet · delete deploy temp files and stop every session agent |

**A new Pi.** Start from stock Raspberry Pi OS with root SSH login and password authentication enabled, then run `login <module> init <host>`: the first connection falls back to the root password, and the installer replaces root's `authorized_keys` with `rpi/config/authorized_keys` (the public half of `mgmt/keys/rpi.rsa`, git-ignored) and installs an `sshd_config` that allows root by key only (`PermitRootLogin without-password`, `PasswordAuthentication no`).

After a deploy a menu offers re-deploy, update packages, reboot (a Pi reboots into read-only mode with `rpi ro`) or a shell.

**Server deploy.** Copies `<host>/config` to a temp folder (for `automate`, also `www/html` and `www/nodeapi` into it, and `www/install.sh` as `www-install.sh`), tars it, `scp`s it to `/tmp`, untars to `/tmp/config` and runs `/tmp/config/installer.sh` as root. Every server installer follows the same shape: apt packages, users (`tank` uid 1000 and group `shared` gid 1000, which the LXC idmaps pass through unshifted), sshd config and `authorized_keys`, `profile`, `sysctl.conf` (the VMs only; an LXC installs its `config/sysctl-net.conf` as `/etc/sysctl.d/90-net.conf` and deletes `/etc/sysctl.conf`, and `pve` uses files in `/etc/sysctl.d/`), service files started at boot with `systemctl enable` (each unit has an `[Install]` section), then deletes `/tmp/config`. No host boots through `rc.local`: every server installer deletes `/etc/rc.local`, `/etc/systemd/system/rc-local.service` and its `multi-user.target.wants` link.

**Site icons.** The Automate site's Font Awesome sheet and fonts (`styles/icons.min.css`, `fonts/fa-*.woff2`) are not in the repo; they live only in the cache `/tmp/proos-fontcache` on `mgmt` (the repo is read-only there). Before every deploy of the site (`automate` and every Pi), `login.sh` checks the cache against the site with `www/fontawesome/build-icons.py --check`, builds into it with `build-icons.py --out` when a page names an icon it lacks (or after a reboot cleared `/tmp`), and copies the cached files into the deploy's copy of the site (a work folder under `/opt/deploy` for a Pi), each step printed as an `Icons:` line. The cache stays after a deploy, so later deploys reuse it, and a lock file in it makes parallel deploys (tmux tiles) take turns. A failed build sends the cache's older build with a warning (icons added since show blank); with no build at all, or a cache that cannot be written, the site goes with every icon blank, also with a warning. The build needs `python3-fonttools` and `python3-brotli`, which `mgmt/config/installer.sh` installs.

**Pi deploy.** If the root filesystem is an overlay it first runs `rpi rw` and waits for the reboot. Then it rsyncs, in order: `rpi/` → `/opt/rpi`, a copy of `www/html/` with the icons from the cache → `/opt/rpi/config/html/`, `www/nodeapi/` → `/opt/rpi/config/nodeapi/` (replacing what an earlier deploy left there), `www/install.sh` → `/opt/rpi/config/www-install.sh`, `<module>/` → `/opt/rpi/` (excluding `config`, `photos` and `sources`), and `<module>/config/` → `/opt/rpi/config/module/` (replacing what an earlier deploy left there), writes the module name to `/opt/rpi/config/hostname` and runs `/opt/rpi/config/installer.sh`.

Because the module is copied over the base, **a module's files replace the base's files of the same name**: `<module>/boot.sh` replaces `rpi/boot.sh`. The one exception is the module's `config/`, which lands beside the base's as `/opt/rpi/config/module/`, so its `installer.sh` and `config.txt` do not replace the base's.

## Raspberry Pi platform (`rpi/`)

Requires Raspberry Pi OS on Debian **trixie**; the installer refuses anything else.

### Installer (`rpi/config/installer.sh`)

1. **First run only** (no `/etc/rpi-conf.done`): locale, time zone, `pi` user, a long apt package list (build tools, GStreamer, ffmpeg, Bluetooth, node, lighttpd, motion; no X11 desktop), purges cron, logrotate, swap, PulseAudio/PipeWire, cups and others, deletes old `rpi-*` units and `/etc/camcleanup.conf`.
2. **Every run**: read-only boot partition, `config.txt`, sshd and key, `sysctl`, NetworkManager, journald (to RAM), the removal of the old `fcserver` (its unit, binary and `fc.*.json` maps, which an earlier deploy left) and the install of `libusb-1.0-0-dev` when missing, systemd units from `config/systemd/` into `/etc/systemd/system/`, `/etc/netmode.sh`, `/etc/netwatchdog.sh` and `/etc/preinit.sh`.
3. **Node API**: moves `rpi/controller.js`, `rpi/ledparser.js` and `rpi/custom.js` (or the module's `config/custom.js`) over the shared ones in the staged API, to be installed with the website in step 4.
4. **Website**: rsyncs the staged html into `/var/www/html` (keeping `ram/`), sets `PAGE_NAME` in `opts.js` to the module's `brand.txt` name (so `main.js` titles the page with it and draws a Pi page, not the server's), then runs `www/install.sh` (staged as `www-install.sh`), which installs the staged API into `/opt/nodeapi` (copying new and changed files, deleting files no longer deployed and printing a table of each; `npm install` only when `package.json` or `package-lock.json` changed, tracked in `.deps.hash`) and minifies the site (all but `opts.js`), and gives `www-data` sudo on `relaxrun.sh` and on the exact `netmode.sh` commands the Wi-Fi selector runs (`wifilist`, `wifistatus`, `apd`, and `join` through `systemd-cat`) only.
5. Bluetooth, ALSA, Samba USB share, udev USB automount, motion defaults, hostname and `/etc/hosts`.
6. **`config/cleanup.sh`**, once per Pi (skipped while `/etc/rpi-cleanup.done` exists; delete it and deploy to run it again), so the system fits an 8 GB card: swaps `libopencv-dev` for `libopencv-core-dev` + `libopencv-videoio-dev`; purges the X11 desktop, the `arduino` apt package and its AVR toolchain, USB Wi-Fi dongle firmware, the `v6` kernels, every kernel but the running and newest, and all kernel headers; deletes `arduino-cli` and `~/.arduino15` unless the module's `config/installer.sh` installs it (only `brpi` does); installs `config/dpkg-nodoc.conf` as `/etc/dpkg/dpkg.cfg.d/01-nodoc` and deletes docs, man pages and non-English translations; clears the apt lists and npm cache.
7. **`config/compile.sh`**: builds the C/C++ programs (below).
8. First run: enables `ssh avahi-daemon proinit NetworkManager timesyncd`, disables the rest (lighttpd, bluetooth, smbd, hostapd …), touches `/etc/rpi-conf.done`.
9. Runs `/opt/rpi/config/module/installer.sh` (the module's own installer, from `<module>/config/installer.sh`), then **deletes `/opt/rpi/config/module`**; restarts lighttpd and nodeapi; links `/usr/bin/rpi` → `rpi.sh`; deletes `/opt/rpi/config`.

### Boot sequence

`proinit.service` (after `network-online.target`) runs `/etc/netmode.sh boot`, then `/opt/rpi/boot.sh` — the module's own boot script. Module boot scripts start only the services that module needs, passing settings through `systemctl set-environment` (e.g. `rpi_ledtype`, `rpi_ledmaxbright`, `rpi_gpipin_1`, `rpi_imx*`), which the `rpi-*.service` units read. Nothing module-specific is enabled at boot; services are started by `boot.sh`.

### Read-only root

Pis run with an OverlayFS root, so writes go to RAM and the Pi can be unplugged safely (the SD cards used to corrupt when a Pi lost power). `rpi rw` / `rpi ro` reboot into read-write / read-only (via `raspi-config nonint disable_overlayfs`/`enable_overlayfs`); the boot partition is remounted rw only for the moment it is written. Anything that must survive a reboot on a Pi has to be written in rw mode or to the boot partition / a USB drive.

### Networking (`rpi/config/netmode.sh`, `rpi/config/netwatchdog.sh`)

`netmode.sh` takes the mode commands `boot`, `client`, `apd`, `delwifi` and `join`, and the status commands `inapd` and `inclient` (exit 0 when that mode is active), `ssid` (prints the client network name), and the website Wi-Fi selector's `wifistatus` and `wifilist`, which change nothing. `wifistatus` prints `SAVED|<network in wpa.conf>`, `ADDRESS|<wlan0 IPv4>`, `HOTSPOT|<hotspot name>`, `HOST|<host name>`, `SIGNAL|<the network in use's signal, 0-100, as NetworkManager last measured it, with no rescan; empty off a network>`, `LINK|<ethernet while eth0 has an IPv4 address, else wifi>` and last `MODE|<client, hotspot, joining or off>` (the website's top bar network icon reads it at load); `wifilist` prints the same, then a scan, one `NET|<* in use or ->|<signal>|<security>|<channel>|<name>` line per access point. The radio cannot scan while it is a hotspot, so every client scan is kept in `/run/netmode-scan.txt`, and `apd` takes one more before the hotspot starts; in hotspot mode `wifilist` lists that kept scan after a `SCANAGE|<epoch ms>` line, and a `SCANERR|<reason>` line says why there is no scan. `join` (started by the Pi's node API for `wifijoin`, in the background) saves the network in `/run/nodeapi/wifidata` (the API's own folder, `RuntimeDirectory=nodeapi` in `nodeapi.service`) as `wpa.conf` (with none, it rejoins the saved one), switches to client mode and waits; a Pi that has not joined once `nmcli con up` and 20 s more are over gets its old `wpa.conf` back and goes back to its old mode (hotspot or client), so a wrong password never strands it. Meanwhile `/run/netmode-join.active` makes the status say `joining`, and a lock keeps a second join out. Wi-Fi credentials live on the boot partition (`/boot/firmware/wpa.conf`, `NAME|$|PASSWORD`, written by the website's Wi-Fi selector through `wifijoin`). The client profile (`RPiWiFi`) connects on 2.4 GHz only: on 5 GHz ktchpi stopped receiving broadcasts, so other hosts lost it once their ARP entry expired. Flags on the boot partition: `disable.wifi`, `apd.enable` (start as hotspot `RPiHotspot`). With no known network at boot the Pi falls back to hotspot mode with a captive DNS (`captive.conf`). `rpi-netwatchdog.service` runs `netwatchdog.sh` (installed as `/etc/netwatchdog.sh`, started from a module's `boot.sh`), which waits out access point outages and recovers a dropped Wi-Fi connection in stages (rejoin, driver and firmware reload, reboot) without writing to disk, and stands aside while a `join` runs; it runs `/etc/netmode.sh` as a command (`client` to rebuild the connection, the status commands for the mode and network name) rather than loading its functions, and its tunables are at the top of the script.

### `rpi` command (`rpi/rpi.sh`)

`ro`, `rw`, `update`, `expand` (refused once `/etc/fallbackpart.enabled` exists), `net`, `wifiscan`, `wifistats`, `togglenet`, `client`, `apd`, `apdonboot`, `enablewifi`/`disablewifi`, `delwifi`, `resetbt`, `restart-alsa`, `temp`, `jl`/`jh` (journal), `running`/`active`/`timers`/`loadtimes`. The website runs only the Wi-Fi selector's commands, `apd`, `wifilist`, `wifistatus` and `wifijoin`, which the Pi's node API (`rpi/controller.js`) runs itself through `netmode.sh` (see *Pi-side node API*); any other command is refused before it has an output file, so the rest stay `login <pi> <cmd>` commands.

### Pi-side node API

The Pis run the same `www/nodeapi/server.js`, but `rpi/controller.js` replaces the server's `controller.js`: its routes are the module's own, from `custom.js`, and it runs the Wi-Fi selector's commands for `/api/svrcmd` itself. Each command (`wifilist`, `wifistatus`, `apd`, and `wifijoin`, the one with an argument, URL-safe base64 of `NAME|$|PASSWORD`) runs `netmode.sh` through `sudo` and writes its output to its own file, `/var/www/html/ram/store/<command>.txt` (`wifilist` → `wifilist.txt`; `store/` is made by `preinit.sh` and the installer), emptied first so it holds only the newest run, between the same `@START` / `@END` lines `file-monitor.sh` writes on `pve`, with two runs of one command taking turns. A run is allowed 120 s, as the page follows its output file rather than waiting on the answer, and one stopped at that limit ends with exit code 143. `wifijoin` leaves the network in `/run/nodeapi/wifidata` (mode 600) and starts `netmode.sh join` in the background under `systemd-cat -t netmode`; `apd` starts `netmode.sh apd` in the background. The base `rpi/custom.js` is a stub with no routes; a module with commands ships `config/custom.js`, which its `config/installer.sh` copies over it. Every route is a `GET` answered as JSON (`www/nodeapi/apiroutes.js`), an unknown one 404:

- `brpi/config/custom.js` (each request flashes the activity LED): serial via `ztermcom` (one FIFO queue, at most 8 waiting) to the amp on `/dev/ttyUSB0` and the bedroom hub on `/dev/ttyAMA0`. Routes: `/api/amp/power` (and `/on`, `/off`, `/toggle`, `/on-last-input`), `/api/amp/input` (and `/opt-a`, `/opt-b`, `/coaxial`, `/aux`), `/api/amp/volume` (and `/up`, `/down`, `/mute`), `/api/bed/leds/color?value=<RRGGBB>`, the relax sounds `/api/relax/menu`, `/api/relax/play?sound=` and `/api/relax/stop` (`relaxSounds` in `opts.json`, `relaxrun.sh` → `rpi-relaxloop.service`), and the raw serial codes `/api/serial/hub?code=` and `/api/serial/amp?code=`.
- `ledwall/config/custom.js`: `/api/serial/stereo?code=` (the stereo's serial codes), `/api/front-button/press` (LED shuffle), `/api/white-led/on`, `/off` and `/toggle`, `/api/pc-power/press`.

`rpi/ledparser.js` replaces the server's LED fan-out with a client of the Pi's own `pixelserver` (below), which does the work: its routes play an effect or a video (`/api/leds/play/<effect>`), a colour (`/api/leds/color?value=<RRGGBB>`), pause (`/api/leds/pause`) and stop (`/api/leds/stop`), and set the brightness (`/api/leds/brightness?value=<n>`) and the effect speed (`/api/leds/speed?value=<n>`); `/api/leds/levels` answers both as `<brightness>~<speed>`. `ledparser.js` itself only picks Shuffle's effect from `ledShuffle` in the API's `opts.json` (`/api/leds/shuffle`), decodes the text scroller's settings, and answers `pixelserver not answering` (or, for the status, off with no levels) when pixelserver is down. `/api/leds/status` answers what the pixels show as JSON with the brightness and speed: `{ effect, state, color, brightness, speed }`, state `off` (stopped, or black), `active`, `paused` (also an effect that ended on its own, or one whose settings it refused) or `color` (RRGGBB); the server's Pixels window reads it. pixelserver keeps that status, so a restart of the node API leaves the pixels and their status as they were.

**pixelserver** (`effects/pixelserver.cpp`, `rpi-pixelserver`) is one program holding everything the pixels need: every effect (`effects.cpp` lists them, one file each), the videos (`video.cpp`), the output to the LEDs and its control API on 127.0.0.1:7892 (`controlserver.h` lists the routes). It runs one effect at a time on a thread of its own (`effectrunner.h`), stopping and joining the one before so no stale frame follows a new picture, and hands each frame to the output thread in memory (`FrameStore` in `framestore.h`). The output sends each frame as it comes; idle (paused, a still colour, stopped) it sleeps until a frame, a change of brightness or speed (the control server wakes it) or the stop, so it costs nothing. The audio effects wait for the microphone in `poll()` together with a stop descriptor, so a stop or a switch away from them never waits out an audio block, and `SIGTERM` wakes the control server at once through a self-pipe (`shutdownsignal.h`). Effects draw into a `LedFrame`, or on a `GridCanvas` copied to the LEDs through a `LedGridMap` (`ledframe.h`), with the colour maths in `colormath.h`; an effect's frames are paced by a `FrameTimer` (`effectclock.h`) on a fixed grid, a late frame drawn at once and the grid kept. Two outputs, picked by `rpi_ledoutput` in the module's `boot.sh`. `fadecandy` drives a Fadecandy board straight over USB with libusb (`fcoutput.cpp`, `fcdevice.cpp`; brightness starting at 175), as fcserver used to: each LED type's wiring is a table of runs in `fcdevice.cpp` (`93ringinv`, `3x60strips`; a new Fadecandy LED type needs one), the brightness goes into the board's 16-bit colour LUT (gamma 2.5) rather than the frame, and the board's firmware interpolates and dithers. A frame is sent the moment the effect draws it, nothing is sent while the picture stands still, a frame after a pause is sent twice so the firmware shows it at once instead of fading it in over the pause, and a board unplugged and plugged back in gets its config, LUT and picture again. `ws281x` drives WS2812s on GPIO 18 through the ws281x DMA library (`ws281xoutput.cpp`, brightness starting at 255), its args `<WxHgrid> <power limit> <rotation>` from `rpi_ledtype`, `rpi_ledmaxbright` and `rpi_ledgridrotate`, and applies the brightness, a 2.8 tone curve and a spatiotemporal dither itself (`ws281xdither.h`), rendering at up to 60 Hz while it has work (a new frame, a brightness, a fade, a dither still settling). Both fade changes of picture in below real speed. It runs as root throughout (the WS2812 DMA hardware and the USB device need it); it starts dark, and on stop (`SIGTERM`) a WS2812 grid is blanked, while a Fadecandy keeps its last frame. A new effect is a class implementing `Effect` (`effect.h`) in its own file with a factory, a row in `EFFECT_FACTORIES` (`effects.cpp`), a name in `compile.sh`'s pixel module list and an entry in `LED_EFFECTS` (`opts.js`). A video by an effect's name plays in its place.

**Effect speed.** pixelserver holds the speed as it holds the brightness: a level 0-255 (`/speed`, `/set?s=<n>`), 255 real speed (where it starts), on a logarithmic scale down to `MIN_SPEED_FACTOR` (0.1×) at 0, all in `effects/effectspeed.h`, and like the brightness not kept over a restart; nothing runs faster than real speed. Each effect runs its animation on an `EffectClock` (`effectclock.h`) that reads the speed from the effect's context while still sending 60 frames a second; `noise` scales its per-frame drift by the speed as well, a video stretches each frame's time, and `spectro` and `oscope` slow only their colours and stars, so the bars and trace keep up with the music. Below real speed the output fades each change of picture in from what is shown over the time the change before it took (`FrameBlender` in `frameblender.h`, mixed in light), so effects that move in whole steps (text scroll, chase, video frames) glide instead of jumping; at real speed frames pass as before. A new effect must take its time from an `EffectClock` to follow the speed.

### Local services and ports

| Program (source) | Unit | Port / interface | Role |
| --- | --- | --- | --- |
| `gposerver` (`gposerver.cpp`) | `rpi-gposerver` | HTTP 127.0.0.1:8770 `/gpio?pin=&state=HIGH\|LOW\|TOGGLE` | GPIO outputs for the node API |
| `pinmon` | `rpi-pinmon-1` | GPIO input | On a falling edge runs `/opt/rpi/<cmd>.sh` (ledwall: `front_btn.sh`, which calls the local API) |
| `ldrdetect` | `rpi-ldrdetect` | GPIO | Light sensor day/night for the camera |
| `pixelserver` (`effects/`) | `rpi-pixelserver` | HTTP 127.0.0.1:7892 control; a Fadecandy over USB, or WS2812 on GPIO 18 | The LED effects, videos and output (see *Pi-side node API*); effects `textscroll maze oscope spectro noise orbits miami stripes chase`, one at a time. Videos (`effects/videos/<name>.mp4`) play in a loop, decoding up to 2 s ahead; a video whose last frame jumps further from its first than 95% of its own frame changes do fades its last 2 seconds into its opening each time it loops (`LoopCrossfadeSeconds`, logged when the first pass ends), and one that already loops smoothly plays as it is |
| `rtspcam` | `rpi-rtspcam` | RTSP :8554/cam | IMX462 hardware H.264 (doorway; notes in `rtspcam.md`) |
| `minimotion` | `rpi-minimotion` | | Motion recorder: reads the RTSP stream, records in `/mnt/ramdisk`, copies clips to every `copy_to` folder at once and logs each one that fails; a clip no `copy_to` folder took goes to `fallback_dir`, or with `fallback_dir = off` is only logged and the clip still leaves the RAM disk; a clip that stays there (or that an earlier run left) is deleted after `temp_max_age`, or oldest first while the RAM disk has less than `temp_min_free` free, so it never fills (`doorway/minimotion.conf`) |
| `ztermcom` (`ztermcom.c`) | CLI | serial | Framed serial request/response to Arduino hubs |
| node API · lighttpd | `nodeapi`, `lighttpd` | :3000 · :80 | Same as the Automate server |

`ledtype.txt` (written by a LED module's `config/installer.sh` under `## Set LED Type`) names the layout: `93ringinv` (ledwall), `3x60strips` (ktchpi), `16x16grid` (ledgrid). The step after it, `## Enable Pixel Menu in Website`, sets `LED_PI` to true in the deployed `/var/www/html/opts.js`, so the Pi's own page draws the Pixels group and the LED text scroller; a new LED module needs both steps.

### Compiling (`rpi/config/compile.sh`)

C/C++ sources are compiled on the Pi at install time. `build()` compiles only when the source's sha256 differs from its archived copy in `/opt/source-backup`, the binary is missing, or a shared dependency changed (for `pixelserver`, every other source and header compiled into it, listed in its section); the source is then **moved** into `/opt/source-backup`. A new program needs a `build`/`tool` line here, and a new pixelserver file a name in its section's lists (a file left out of them neither rebuilds pixelserver when it changes nor, for a `.cpp`, gets compiled in). The installer restarts a running pixelserver on its new build. The ws281x library is built once into `/usr/local`.

## Microcontroller firmware

| Folder | Board | Talks to | Role |
| --- | --- | --- | --- |
| `pico/BathroomLight/` | Pico W | HTTP :4000 | Bathroom light + C4002 mmWave sensor; API reference `.md` alongside |
| `pico/LivingRoomLamp/` | Pico W | HTTP :4000 | Living room lamp (switched lamp + dimmable LED, rotary encoder in a remote box on a 3.5 mm TRS cable, its push button sharing the A line through its own resistor, told apart by voltage on the ADC (GP26); a 1 kΩ + 10 nF filter on each line at the Pico; wiring in `RemoteWiring.svg`); derived from BathroomLight |
| `pico/SmartThermo/` | Pico W | HTTP :4000 | HVAC thermostat (furnace + central AC): W1 / Y1 / G relays, DHT22, ST7735R TFT display, every interlock and lockout from the HVAC control reference, watchdog; API reference `.md` alongside; derived from BathroomLight |
| `automate/devices/InfraredRemoteHub/` | Arduino | serial | Sends IR codes to the stereo's preamp, DAC and sub amp |
| `brpi/BedroomHub/` | AVR | brpi `/dev/ttyAMA0` | Bedroom hub #1: relays, temperature/humidity (DHT), two external serial ports |
| `brpi/BedroomHubExt/` | ATmega328P | hub serial #2 | WS2812 bed strip, switched outlets, bed motor (EAGLE board files alongside) |
| `brpi/BedroomPowerExt/` | AVR | serial | 2×120 VAC + 12 VDC switched controller |
| `brpi/IntegratedAmp/` | Arduino Uno | brpi `/dev/ttyUSB0` | Integrated amp controller; flashed from the Pi with `brpi/update-amp.sh` (`update-bedhub.sh` for the hub) via `arduino-cli` |

Pico firmware is built with the arduino-pico core (`build/rp2040.rp2040.rpipicow/`, git-ignored); Wi-Fi credentials are in `creds.h` (git-ignored). Pico commands use the `http://<host>:4000/api?<cmd>,,<value>~` form, errors as text under HTTP 200.

## Proxmox host (`pve/`)

`pve/config/installer.sh` sets up the host: no-subscription apt source, NIC name pinning (`50-pve-nic*.link`) and the bonded `interfaces`, IOMMU / PCIe passthrough (`grub`, `blacklist.conf`), swap moved to a swapfile on the scratch SSD (turned on from `fstab`, swappiness 10 in `90-swappiness.conf`), `fstab`, the sensor drivers `nct6775` and `coretemp` loaded at boot (`sensors-modules.conf` → `/etc/modules-load.d/sensors.conf`), `proos-boot.service` (CPU governor `performance`, `pve-firewall stop`), postfix mail relay (`sasl_passwd`, git-ignored), apcupsd (APC SC620 UPS), smartd, lm-sensors, ZFS auto-snapshots on `tank/datastore` (hourly/daily/weekly/monthly cron, no 15-minute), scrub/trim cron, the `kernelclean` tool, the scripts the website's file triggers run (kept apart in `pve/config/apiscripts/`, installed into `/usr/bin`: `apicmds.sh`, the `tank-backup.sh` and `pve-backup.sh` backup scripts, the VMs window's `vm-control.sh` (with `jq`), the Disks window's `disk-status.sh` (which finds the drives itself, from the pools and the ext4 mounts), the UPS window's `ups-status.sh`, the Status window's `pve-status.sh`), and the services below. `pve/qemu.conf` is only a placeholder so `login.sh` treats `pve` as a server. `pve/README.txt` holds the ZFS runbooks (new mirror, encrypted backup drive, replacing a data or boot drive) and `pve/zfsman` is a ZFS helper.

Storage: `rpool` (boot, ZFS), `tank` mirrored with `tank/datastore` at `/mnt/datastore` (`data`, `media`, `.regions`), a scratch SSD at `/mnt/pve/scratch` (camera footage, downloads, MP3s, uploads, swap), encrypted external backup pools listed in `bkpdrives.txt` attached under `/mnt/extbkps`.

### Website → host commands

This is how the Automate Server window controls the host:

1. The host mounts a 128 MB tmpfs at `/mnt/ramdisk` (owner `tank:shared`, setgid), bind-mounted into the automate LXC as `/var/www/html/ram` (and into the files LXC as `/mnt/ram`, its RAM share). Its top level holds only the command triggers; everything else is in a folder of its own, made when missing (owner `tank:shared`, setgid) by `file-monitor.service`'s `ExecStartPre` each time it starts, before the guests (`Before=pve-guests.service`). Every file in them is named `<name>.txt`, the folder saying what it is: `store/` the data files (the website's saved state, every command's output, the Server windows' status files, the backup job's log, `bkpworker.txt` and `bkpcancel.txt`, the passfiles), `locks/` the host scripts' locks (`bkpjob`, `pvebackup`, `vmstatus`, `diskstatus`, `upsstatus`, `pvestatus`) and the website's edit locks (`bookmarks`, `lists`), `tmp/` the host scripts' temporary files (a status written there, then renamed into `store/`, and scratch files and folders), and `spool/` the claimed triggers. The website reads and writes only `store/` and, in `locks/`, its own edit locks (`/api/read`, `/api/write`).
2. The node API's `runServerCommand(<name>)` (`www/nodeapi/controller.js`) creates an empty `ram/<name>.txt`. The Server window's Archive dialog runs it through `GET /api/svrcmd` (`www/nodeapi/svrcmd.js`), which follows the command's output file and streams it to the page; users asking for a command already running share its one run, and a command whose output file is in use (the region commands) waits for it.
3. `file-monitor.service` (`pve/config/file-monitor.sh`) watches the ramdisk's top level with inotify (not its folders, so nothing in them is ever taken for a command), claims each `*.txt` trigger atomically into `spool/`, and runs `/usr/bin/apicmds.sh <name> /mnt/ramdisk` (`pve/config/apiscripts/apicmds.sh`) in the background (at most 4 at once). Each command's output goes to a file in `store/` or to the journal, picked by its row in `outputRoutes` at the top of the script (`<command glob>|<file or journal identifier>|<mode>`); a trigger with no row is not run, only deleted and logged to the journal, as `store/` holds the data files too and a trigger named as one (`lists.txt`) must never empty it. The Archive's attach and detach (`mnt_arch_region`, `unmnt_arch_region`) share `regions.txt`, the backup wizard's `bkp_*` commands go to `bkplog.txt` (see *Backup jobs*), and the commands whose output only a person reads go to the journal, under their script's name: the VMs window's `vm_*` commands (`journalctl -t vm-control`, see *VMs window jobs*), the Disks window's `disks_*` (`-t disk-status`), the UPS window's `ups_*` (`-t ups-status`) and the Status window's `pve_*` (`-t pve-status`). In `replace` mode, the default, the file is emptied before the command runs, so it holds only the newest run, and commands sharing the file wait for each other under a lock on it and run one at a time (the command itself gets the lock's descriptor closed, so a VM, container or mount it starts does not keep holding it); `append`, the backup wizard's, adds to the end with no emptying and no waiting, as a cancel has to reach a running job's log; `journal` hands the command to `systemd-cat` with its identifier, stdout at notice and stderr at warning, with no file and no waiting, as the VMs window's status is asked for every few seconds. A command sent to the journal prints only what a person needs, one line each: its errors, and a VM job's steps and outcome, so a status asked for every few seconds writes nothing there unless it fails. A new command needs a row, its own file being `<command>.txt` unless it shares one, and a name in `OUTPUT_FILES` (`www/nodeapi/svrcmd.js`) if the page follows it through `/api/svrcmd`. A new data file goes in `store/` (a lock in `locks/`, a temporary file in `tmp/`), never at the top level, where any `.txt` name is consumed as a command. `pve/config/installer.sh` restarts the service on its new script unless a backup job holds its lock (`locks/bkpjob.txt` or `locks/pvebackup.txt`, which exist only while a job runs; the VMs, Disks, UPS and Status windows' `locks/vmstatus.txt`, `locks/diskstatus.txt`, `locks/upsstatus.txt` and `locks/pvestatus.txt` stay after use and are not checked).
4. In `replace` mode the run's output sits between `@START|<name>|<epoch ms>` and `@END|<name>|<exit code>|<epoch ms>` lines, written by `DISPATCH`, by which `/api/svrcmd` finds the run it asked for and knows when it has ended; the website can also read the file through `/api/read?file=<file>` (the file name in `store/` without `.txt`, `regions` for the Archive). There is no shared log.

`apicmds.sh` commands: the backup wizard's jobs, every `bkp_*` command (handed to `/usr/bin/tank-backup.sh`, `pve/config/apiscripts/tank-backup.sh`; see *Backup jobs*), the Archive (`mnt_arch_region` mounts `.regions/Archive` with gocryptfs at `/mnt/fusemnts/Archive`, with the password in `ram/store/fusearch.txt`, shredded on every path once read; `unmnt_arch_region` unmounts it; each prints its steps for the website's loading gauge as `@STEP|<state>|<n>|<count>|<detail>` lines, then one `@RESULT|<state>|<detail>`, the states listed in `apicmds.sh`: steps `checking`, `detaching`, `unlocking`, `shredding`, `verifying`, results `attached`, `detached`, `notattached`, `busy` (in use, so fusermount could not unmount it), `wrongpass` (gocryptfs exit 12), `failed`), the VMs window's, every `vm_*` command (handed to `/usr/bin/vm-control.sh`, `pve/config/apiscripts/vm-control.sh`; see *VMs window jobs*), the Disks window's, every `disks_*` command (handed to `/usr/bin/disk-status.sh`, `pve/config/apiscripts/disk-status.sh`; see *Disks window status*), which replaced the old `pve_listsnaps` snapshot list, the UPS window's, every `ups_*` command (handed to `/usr/bin/ups-status.sh`, `pve/config/apiscripts/ups-status.sh`; see *UPS window status*), and the Status window's, every `pve_*` command (handed to `/usr/bin/pve-status.sh`, `pve/config/apiscripts/pve-status.sh`; see *Status window status*), which replaced the old `syslog` command and its `sys-check` tool. A command handed to its own script is `exec`ed by `RUN_SCRIPT` with the same two arguments (`<name> <RAM disk>`), so each script can also be run by hand, e.g. `tank-backup.sh bkp_status /mnt/ramdisk`. A new server command needs a case here, a row in file-monitor's `outputRoutes` and a button or window in `www/html/server.js`; a script of its own goes in `pve/config/apiscripts/`, installed by `pve/config/installer.sh` under `## File Trigger Scripts`.

### Backup jobs (`tank-backup.sh`)

The website's backup wizard (Server > Options > Backup) runs every backup as a job on the host: attaching the external backup pools, backing tank up to them, backing the guests up, and detaching the pools. It runs apart from `/api/svrcmd`: the API (`www/nodeapi/backup.js`, `/api/backup/…`) drops a `bkp_*` trigger, file-monitor appends the command's output to `ram/store/bkplog.txt` (its `append` row in `outputRoutes`), and the job writes its own log there.

The pools in `bkpdrives.txt` (installed as `/opt/bkpdrives.txt`; `tank`, `datastore` and `rpool` refused) are encrypted ZFS pools, each with one `<pool>/extbkp` dataset mounted at `/mnt/extbkps/<pool>` (set up as in `pve/README.txt`).

| Command | Job | Does |
| --- | --- | --- |
| `bkp_attach` | `attach` | The API writes the passphrase to `ram/store/bkppwd.txt` (mode 600) first. Each connected pool (`zpool import` lists it) is imported, its key loaded and its dataset mounted, one step per pool; one whose key or mount fails (a wrong passphrase) is exported again, so nothing stays half attached. Pools not connected are only listed. The passphrase is shredded when the job ends, even when refused |
| `bkp_standard` · `bkp_checksum` | `standard` · `checksum` | One step per share of each attached pool: `data` → `Data`, `.regions` → `.Regions` and `media` → `Media`, the last skipped on a `usb256` pool. A pool's drive type is its name before its first dash, one of `poolTypes` at the top of `tank-backup.sh` (`hdd4tb,hdd2tb,usb256`; a pool of any other type is skipped), and each type has per-share rsync excludes (`<type><share>Excludes`): `usb256` skips disk images and Games, `hdd2tb` skips `TV Shows`, `hdd4tb` copies everything. With `--delete-excluded`, a newly excluded path is deleted from the drive at its next backup. `--checksum` for `bkp_checksum`, rsync's `--info=progress2` turned into progress events and each item it changes on the drive (its `--out-format` itemize line) into a file event, at most 1500 per share, the rest counted. Only a pool ZFS has mounted at `/mnt/extbkps/<pool>` (its `mounted` and `mountpoint` properties and the mount on that folder) is written; a share is synced only when its sanity path is on tank (`Projects/ProOS`, `.regions/DB`, `media/Music`). A pool's date goes into `/mnt/extbkps/status.txt` only when every share's rsync answered 0, or 24 (files vanished, a warning). The LEDwall's white LED is lit meanwhile |
| `bkp_standard_eject` · `bkp_checksum_eject` | as above | The same, then detaches the pools in the same job, unless it was cancelled |
| `bkp_vms` | `vms` | `pve-backup.sh`: a vzdump of each guest, one step each (a KVM guest's vzdump percent as progress) |
| `bkp_detach` | `detach` | Every imported backup pool, mounted or not, is unmounted, its key unloaded and exported, one step each; a busy one stays attached |
| `bkp_cancel` | | Stops the running backup or VM backup: kills its worker (the rsync, or `pve-backup.sh` and its vzdump) by the PID in `ram/store/bkpworker.txt`. The pools stay attached and the pools finished before keep their dates |
| `bkp_status` | | Rewrites `ram/store/bkpstatus.txt`, printing nothing |

One job runs at a time: `ram/locks/bkpjob.txt` holds `<job>|<pid>`, and a job asked for meanwhile is refused (`@REFUSED` in the running job's log; the API refuses it first). Every job and `bkp_status` rewrite `ram/store/bkpstatus.txt`: `STATE|<idle or job>`, `UPDATED|<time>`, then `POOL|<name>|<state>|<last backup>|<shares>|<free bytes>|<size bytes>` per pool, the state `attached`, `unmounted` (imported, not mounted), `connected` or `absent`, and the free space and size what `zfs list` gives for an attached pool (empty for any other).

Each job begins `ram/store/bkplog.txt` afresh (a new file, so the API can tell a new job's log by its inode) and logs plain text lines and event lines, which the wizard draws from. Their fields, split by `|`, are listed at the top of `tank-backup.sh`:

| Event | Meaning |
| --- | --- |
| `@JOB\|<job>\|<epoch ms>` | The first line |
| `@PHASE\|<phase>` | `attach`, `backup`, `record`, `detach` |
| `@STEP\|<n>\|<count>\|<group>\|<item>` | A step of the phase starts: pool and share, guest id and name, or pool and `attach` / `detach` |
| `@PROGRESS\|<step %>\|<overall %>\|<transferred>\|<rate>\|<eta>` | At most once per percent or every 5 s; step % is `-` while the worker gives none (an LXC's vzdump) |
| `@STEP_END\|<n>\|<ok, warn, failed or cancelled>\|<detail>` | The step's outcome |
| `@FILE\|<change>\|<path>` | A backup step changed this on the drive: `new`, `updated`, `deleted` or `attrs` (attributes only), the path relative to the share (a folder's ending in `/`, a link's adding ` -> <target>`). The first 1500 of a step (`fileListMax`) are listed; a folder whose times or permissions alone changed is left out |
| `@FILE_MORE\|<count>` | At the end of a step that changed more: how many were not listed |
| `@POOL\|<pool>\|<outcome>` | `attached`, `already`, `wrongpass`, `failed`, `done`, `incomplete`, `skipped`, `detached`, `busy` |
| `@CANCEL\|<epoch ms>` · `@REFUSED\|<job>\|<running>` | Cancel asked for; a job refused |
| `@DONE\|<job>\|<ok, failed or cancelled>\|<summary>\|<epoch ms>` | The last line (`failed`, `interrupted` when the job was killed), with when the job ended |

### VMs window jobs (`vm-control.sh`)

The website's VMs window (Server > Options > VMs) starts and shuts down the Proxmox guests and reboots the reboot-only ones (the script and the API also take a force stop, and a reboot of any guest, which the window does not offer). The guests the window sees are listed at the top of `vm-control.sh` in three lists of Proxmox ids split by commas, and a guest listed in any of them is exposed: `onOffGuests="103,104,105,107"` are started and shut down by their switch; `rebootOnlyGuests="100,108"` can only be rebooted, so the window has no switch for one, asks before rebooting it, and the API and the script both refuse anything else; and `viewOnlyGuests="101,102,106"` are only shown, their tiles having no switch or Reboot, and the API and the script refusing every job for one. A guest in none of them is never listed or checked, and every command naming one is refused by the script and, as it is missing from the status, by the API; a change takes a `pve` deploy. A guest may be in one list only: one in two, or an entry that is not an id, makes the script refuse every command (`CHECK_GUEST_LISTS`, which says which guest and lists in one journal line, `journalctl -t vm-control`), so the window answers No answer until the lists are fixed. Everything else shown about an exposed guest comes from Proxmox (templates are never listed): its type from which config folder in `/etc/pve` holds it, its name (an LXC's hostname) and its state; renaming a guest needs nothing in this repo. A running guest counts as up once its SSH server answers (an `SSH-` banner) on port 22 of `<name>.home`, or, for one listed in `pingTestOnlyGuests` (`pingTestOnlyGuests="100,101"`, the same format; a guest with no SSH server), once it answers a ping there. The API (`www/nodeapi/vms.js`, `/api/vms/…`) drops a `vm_*` trigger and file-monitor sends the command's output to the journal (its `journal` row in `outputRoutes`, `journalctl -t vm-control`).

| Command | Does |
| --- | --- |
| `vm_status` | Rewrites `ram/store/vmstatus.txt`, printing nothing: every exposed guest's live state from `pvesh get /nodes/<node>/qemu` and `…/lxc` (read through `jq`), its policy from the list it is in (`full` for `onOffGuests`, `reboot`, `view`), its check from `pingTestOnlyGuests`, its last job, and, for a running guest, its SSH or ping check, all at once (2 s at most). One `vm_status` writes at a time, under `ram/locks/vmstatus.txt`, and its `UPDATED` is taken once it holds the lock, before the guests are read, so a status is never replaced by an older one and one `UPDATED` at or after a time was read after it. The API asks for one on every read, every 5 s while the window is open |
| `vm_start_<id>` | `qm start` / `pct start`, then waits until it is up: its SSH (or its ping) checked every 2 s for 180 s, `up` once it answers, `noanswer` when it never does, `failed` when the guest stops meanwhile |
| `vm_shutdown_<id>` | `qm shutdown` / `pct shutdown` with a 120 s timeout: `stopped`, or `timeout` when it still runs |
| `vm_reboot_<id>` | `qm reboot` / `pct reboot` with the same timeout, then waits until it is up as a start does |
| `vm_stop_<id>` | `qm stop` / `pct stop` at once (a force stop; not in the window) |

A guest's job does not run under file-monitor: `vm_<action>_<id>` hands it to a systemd unit of its own, `proos-vm-<id>.service` (`systemd-run --collect`, its output in the journal under the same `vm-control` identifier: one line as the job begins, one as it waits for its guest and one with its outcome, a refusal or failure at warning, marked `<4>` as a unit has one level for stdout and stderr), so a start waiting minutes for its guest takes none of file-monitor's four slots and the status keeps coming, several guests can start at once, and a file-monitor restart (a deploy) leaves the jobs running. A second job for a guest whose unit still runs is refused, and only logged, leaving the running job's file alone (also when two arrive together and `systemd-run` turns the second away). Each job rewrites `ram/store/vmjob-<id>.txt` at each phase (`<action>|<phase>|<outcome>|<started ms>|<phase ms>`), which `vm_status` reads into the guest's row; a job whose unit ended with no outcome is reported `interrupted`. The rows of `store/vmstatus.txt` are listed at the top of `vm-control.sh`:

```
UPDATED|<epoch ms>
GUEST|<id>|<qemu or lxc>|<name>|<status>|<full, reboot or view>|<ssh or ping>|<answered 1, 0 or ->|<uptime s>|<cpus>|<Proxmox lock>|<job action>|<job phase>|<job outcome>|<job started ms>|<job phase ms>|<job running 1 or 0>
```

### Disks window status (`disk-status.sh`)

The website's Disks window (Server > Options > Disks) shows the host's pools and drives as a tree, each drive's SMART data, and the datastore's ZFS snapshots, read for the page. It only reads, so it has one command. The API (`www/nodeapi/disks.js`, `/api/disks/status`) drops a `disks_status` trigger and file-monitor sends the command's output (errors only, one line each) to the journal (its `journal` row in `outputRoutes`, `journalctl -t disk-status`).

`disks_status` rewrites `ram/store/diskstatus.txt`, printing nothing, under `ram/locks/diskstatus.txt`, through a temporary file renamed into place: `zpool list` and `zpool status -P` for every pool (its scrub or resilver, and each line of its config with its depth and the disk under it), `zfs list` for every dataset, `df` for each mounted ext4 file system (the scratch SSD), `smartctl --json -n standby` for every whole disk the host finds, with no list to keep: each disk in an imported pool, in `zpool status`' order (an attached backup drive included; a device whose disk is gone is shown only in its pool's config), then each disk holding a mounted ext4 file system (`fsTypes`), keyed by its `/dev/disk/by-id` name, a non-`wwn-` one first (`DRIVE_PATHS`), all at once and 20 s at most each (a drive asleep is left asleep and listed as such, one that does not answer as missing; a drive behind a USB bridge that answers with no SMART status is asked again with `-d sat`), and `zfs list -t snapshot` for `tank/datastore` (`snapshotDataset`), with how many of each label zfs-auto-snapshot keeps, read from its cron files. It changes nothing on any drive or pool: smartctl gets only its read options (and `-d sat`), and only for a path under `/dev/` that is a block device, `zpool` and `zfs` only list and give status, and everything it writes, its temporary files (in `tmp/`) included, goes into the RAM disk, which it refuses unless it is a tmpfs. The rows are listed at the top of `disk-status.sh`:

```
UPDATED|<epoch ms>
POOL|<pool>|<health>|<size>|<allocated>|<free>|<fragmentation %>|<capacity %>|<scan kind>|<scan state>|<scan time s>|<scan errors>|<scan percent>|<errors>
DEVICE|<pool>|<depth>|<name>|<state>|<read>|<write>|<checksum>|<note>|<disk>
DATASET|<name>|<type>|<used>|<available>|<referenced>|<used by snapshots>|<mountpoint>|<compression ratio>
FS|<mountpoint>|<source>|<type>|<size>|<used>|<available>|<disk>
DISK|<by-id name>|<disk>|<active, standby or missing>|<serial>|<model>|<firmware>|<capacity>|<rpm, 0 an SSD>|<PASSED, FAILED or ->|<temperature>|<power-on hours>|<power cycles>|<reallocated>|<pending>|<uncorrectable>|<crc errors>|<load cycles>|<wear used %>|<error log count>|<test type>|<test passed>|<test hours>|<test status>
ATTR|<by-id name>|<id>|<name>|<value>|<worst>|<threshold>|<raw>|<when failed>
SNAPSET|<dataset>
SNAPKEEP|<label>|<keep>
SNAP|<name after the @>|<created s>|<used>|<referenced>
```

### UPS window status (`ups-status.sh`)

The website's UPS window (Server > Options > Battery) shows the APC UPS's state and readings: what `apcaccess status` reports from `apcupsd` (configured by `pve/config/apcupsd.conf`). It only reads, so it has one command. The API (`www/nodeapi/ups.js`, `/api/ups/status`) drops a `ups_status` trigger and file-monitor sends the command's output (errors only, one line each) to the journal (its `journal` row in `outputRoutes`, `journalctl -t ups-status`).

`ups_status` rewrites `ram/store/upsstatus.txt`, printing nothing, under `ram/locks/upsstatus.txt`, through a temporary file renamed into place: one `FIELD` row per line `apcaccess` prints, in its order and as it prints them (given up on after 10 s), or an `ERROR` row with its first line when it gave none (`apcupsd` stopped, the UPS's cable out). It writes only into the RAM disk, which it refuses unless it is a tmpfs. The rows are listed at the top of `ups-status.sh`:

```
UPDATED|<epoch ms>
ERROR|<reason>
FIELD|<name>|<value>        FIELD|LINEV|120.9 Volts · FIELD|END APC|2026-12-12 20:35:21 -0500
```

### Status window status (`pve-status.sh`)

The website's Status window (Server > Options > Status) shows the Proxmox host's state: its version, kernel and uptime, the CPU's use, load and busiest processes, the temperatures and fans lm-sensors reads, memory and swap, the bonded links, its addresses and traffic, and the main Proxmox packages' versions. It only reads, so it has one command. The API (`www/nodeapi/pvestatus.js`, `/api/pve/status`) drops a `pve_status` trigger and file-monitor sends the command's output (errors only, one line each) to the journal (its `journal` row in `outputRoutes`, `journalctl -t pve-status`).

`pve_status` rewrites `ram/store/pvestatus.txt`, printing nothing, under `ram/locks/pvestatus.txt`, through a temporary file renamed into place, in about a second: the CPU's and each process's use are worked out from `/proc/stat` and `/proc/<pid>/stat` read twice, half a second apart (`sampleSeconds`), the temperatures and fans from `sensors -j` (through `jq`), the bond from `/proc/net/bonding/bond0`, the bridge `vmbr0`'s address and gateway from `ip`, the versions from `pveversion -v`, and the public address from ipecho.net (given up on after 3 s), asked for meanwhile. A process of a guest is named by its guest, from its cgroup (`qemu.slice/<id>.scope`, `lxc/<id>`) and the guest's config in `/etc/pve`. The fans shown, their names and their most rpm (which sizes their bars) are `fanLabels` at the top of the script, the board's `nct6776` fan inputs, the CPU fan first. It writes only into the RAM disk, which it refuses unless it is a tmpfs. The rows are listed at the top of `pve-status.sh`:

```
UPDATED|<epoch ms>
HOST|<host name>|<pve-manager version>|<kernel>|<uptime s>|<booted epoch ms>
LOAD|<1 min>|<5 min>|<15 min>
CPU|<model>|<cores>|<threads>|<MHz now>|<MHz most>|<busy %>|<user %>|<system %>|<I/O wait %>
TEMP|<chip>|<label>|<°C>|<high °C>|<critical °C>
FAN|<sensor label>|<name>|<rpm>|<most rpm>
MEM|<total kB>|<available kB>|<free kB>|<cache kB>|<swap total kB>|<swap free kB>|<ZFS ARC bytes>
BOND|<name>|<mode>|<hash policy>
LINK|<interface>|<up or down>|<Mb/s>|<duplex>|<link failures>
ADDR|<interface>|<address/prefix>
GATEWAY|<address>
PUBLIC|<address>
TRAFFIC|<interface>|<received bytes>|<sent bytes>|<errors>|<dropped>
PROC|<cpu or memory>|<pid>|<%cpu>|<resident kB>|<user>|<command>|<guest id>|<guest name>
PKG|<package>|<version>
```

### Google Drive mount (`rclone-gsync`)

`rclone-gsync.service` mounts the rclone remote `gsync` at `/mnt/rclone/gsync` on the host as `tank:shared` (the unit is based on a plain `rclone mount` service, with its VFS cache on the scratch SSD at `/mnt/pve/scratch/rclone`). Because `tank` owns the datastore, the AppArmor profile `pve/config/apparmor-rclone-gsync` (installed as `/etc/apparmor.d/rclone-gsync`) confines rclone and its `fusermount` to the config `/etc/rclone/rclone.conf`, the cache and the mountpoint. systemd's own sandboxing cannot do this: its namespacing options would hide the mount from the host, and its seccomp options imply `NoNewPrivileges=`, which stops the setuid `fusermount`. `pve/config/fuse.conf` adds `user_allow_other` so the mount can be shared. The files LXC gets `/mnt/rclone` through an `lxc.mount.entry` rbind added by hand to `/etc/pve/lxc/101.conf` (`rbind,rslave,create=dir,optional`, as for `/mnt/fusemnts`) and shares it as GSync; running rclone on the host also keeps a vzdump freeze of the LXC from deadlocking on the FUSE mount. The service waits for its config, and the setup steps are in `pve/README.txt`.

### Persistent state and backups

- **Website state** (`store/bookmarks.txt`, `store/lists.txt`, their lock and password files) lives only in the RAM disk. `hourly.sh` (`hourlyjob.timer`, and `hourlyjob-sd.service` on shutdown) copies them to `/mnt/datastore/data/Documents/` (`Bookmarks.txt`, `Lists.txt`, keeping a `.bak`), and restores them into the RAM disk when they are missing after a reboot.
- **The VM backup** (the backup wizard's `vms` job; `pve-backup.sh pve_vmsbkp /mnt/ramdisk` by hand, `pve/config/apiscripts/pve-backup.sh`) vzdumps every guest (`guestList` and `BACKUP_GUEST` in `pve-backup.sh`), copies each guest's archives and logs (`vzdump-*`, git-ignored) into its own folder (101 → `files/`, 104 → `cifs/`; the router and UniFi, which have no host folder, into `router/` and `unifi/`, made on first run), and **overwrites `<host>/lxc.conf`, `appletalk/qemu.conf`, `xana/qemu.conf`, `router/vzdump-qemu-100.conf` and `unifi/vzdump-qemu-107.conf` in this repo** from `/etc/pve`. Those files are generated snapshots of the live config: edit the guest in Proxmox, not here. The router's and UniFi's are not named `qemu.conf`, so `login.sh` does not take their folders for servers. `pve/vmbkps/` holds older backups from before.

## Conventions across the repo

Code style rules (naming, comments, shell, JavaScript and CSS) live only in [`CODESTYLE.md`](CODESTYLE.md), imported at the end of this file. This section covers how the repo is organised and worked on.

- Camera cleanup (`rpi/camcleanup.sh`, `rpi-camcleanup.timer`) takes every setting from `/etc/camcleanup.conf`, which a module's `config/installer.sh` copies from its `config/camcleanup.conf` (`doorway`, `homepi`); a Pi without one never runs it, and an installer reset deletes it before the module's installer runs. A location (flash drive, Google Drive, the camera fallback partition) is cleaned only when its `*_PATH` is set; the fallback partition has its own reserve (`FALLBACKPART_RESERVE_GB`), the others share `FREE_SPACE_RESERVE_GB`.
- A new Pi service is a `rpi-<name>.service` in `rpi/config/systemd/`, not enabled, started from the module's `boot.sh` with settings passed by `systemctl set-environment`.
- A new Pi module is a folder with `boot.sh` and `config/{installer.sh,brand.txt,config.txt}`, the same `config/installer.sh` layout as a server (its installer runs after the base's, from `/opt/rpi/config/module/`); `brand.txt` becomes the page title, AirPlay/Bluetooth/Samba name.
- A new server is a folder with `config/installer.sh` and a marker file; add its key as `mgmt/keys/<name>.rsa`, plus an empty `<name>/ssh.pwd` if the key has the shared passphrase.
- A server starts what it needs at boot with `systemctl enable`, never `rc.local`: a service gets a unit with an `[Install]` section (`WantedBy=multi-user.target`), a kernel module a file in `/etc/modules-load.d/`, a sysctl a file in `/etc/sysctl.d/`, a setting with no config file of its own a oneshot unit (`pve`'s `proos-boot.service`), and services that must start one after another with pauses between them stay disabled and are started by a oneshot unit (`appletalk`'s `afp-start.service`: wait 10 s, autofs, `modprobe appletalk`, atalkd, wait 10 s, netatalk and avahi, as its old `rc.local` did, since atalkd fails until the network has its address and netatalk joins AppleTalk only if atalkd is already up). In an LXC only `net.*` settings can be changed (the rest of `/proc/sys` is read-only), so each LXC keeps its settings in `config/sysctl-net.conf`, installed as `/etc/sysctl.d/90-net.conf` and applied at boot by systemd-sysctl: IPv6 off in every LXC, plus low ports for non-root users on `media` (Jellyfin) and `ping_group_range` on `mgmt`. Nothing else goes in it.
- Secrets are git-ignored and must stay out of commits and docs: `mgmt/keys/`, `*.rsa`, `*.pub`, `*.pem`, `*.crt`, `*.key`, `authorized_keys`, `auto.creds`, `creds.h`, `sasl_passwd`, `pia-wg.conf`. Don't print their contents.
- `._*` and `.DS_Store` files are macOS metadata, ignored by git; leave them alone.
- Large binaries in the tree (the guest backups `<host>/vzdump-*` and `pve/vmbkps/`, `rpi/effects/videos/`, `www/fontawesome/`, firmware builds, photos) are backups or assets, not sources to read. Photos of the builds are in `btpi/photos`, `ktchpi/photos`, `ledwall/photos` and `pve/photos`, and are not deployed.
- A repo script is run through `bash` (`bash login.sh`, `bash www/install.sh`), not by its execute bit, which mgmt sees as stored on the server: a file rewritten over the SMB share comes back `0644`, one saved over SFTP keeps the mode its writer gave it, and this workstation's SMB mount shows every file as `0755` whatever it is. A script a program must execute itself (ssh-add's `SSH_ASKPASS`) gets a wrapper written outside the repo; the Pi and server deploys `chmod +x` their installers.
- There is no git or node in this workstation's shell, and no test suite: verify shell changes by reading them, and the website as described in the Automate reference.

Code style: [CODESTYLE.md](CODESTYLE.md)

@CODESTYLE.md

## Automate website reference

Automate reference: [www/CLAUDE.md](www/CLAUDE.md)

@www/CLAUDE.md
