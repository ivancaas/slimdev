# slimdev: design notes and measurements

The detailed behaviour of every part of slimdev, and the measurements behind its defaults. For
what slimdev is and how to install it, see the [README](../README.md).

## What it does

| | |
|---|---|
| **Slim devices** | iOS via [simslim](https://github.com/mobai-app/simslim) (~1.1 GB vs ~3.4 GB). Android: `google_atd`, 2 GB, headless, `-gpu host`, `-read-only`, `-lowram`, `-memory` matching `hw.ramSize`, cameras off (~1.3 GB idle); `--webview` for `google_apis` (~2.3 GB idle). Every boot holds the slim AVD's config.ini to the slim settings (idempotent; the original kept once as `config.ini.bak`), and the guest gets animations off, a cached-process cap, location/bluetooth/sync off, setup marked done (`--webview`), background apps killed and the page cache dropped as root (`--no-tweaks` skips them). |
| **Apps off on `--webview`** | ~47 apps of the `google_apis` image no agent test needs are disabled with `pm disable-user --user 0` (Assistant, YouTube, Maps, Photos, Gmail, TTS, TalkBack, printing, wallpapers, cell broadcast, wellbeing, feedback; list in `src/slim.ts`). Never: Play services, WebView, Chrome, the Play Store, setup wizard, launcher, SystemUI, dialer, contacts, messaging, camera, bluetooth (Android 16 crash-loops without it). A guard watches `system_server` and the package manager afterwards and enables everything again if the guest stops answering. Measured: 2,225 vs 2,303 MB host, +131 MB available in the guest, +12 s on a cold boot (none on `--snapshot`). `--no-debloat` / `SLIMDEV_ANDROID_DEBLOAT=0` turn it off. |
| **Slim any emulator** | `slimdev android slim <id>` applies the guest half (settings, apps off on google_apis, trim) to an emulator slimdev did not boot, without touching its config; the original settings and the disabled apps are recorded per AVD in `~/.cache/slimdev/slim/`. `android unslim <id>` restores them and `config.ini.bak`; `unslim <avd>` restores the config only. |
| **Defaults file** | `~/.config/slimdev/defaults` (or `$SLIMDEV_DEFAULTS_FILE`): `KEY=VALUE` lines with the `SLIMDEV_*` names (the prefix may be left out), `#` comments. The environment wins over the file. `slimdev doctor` shows the values that differ from the defaults and where they came from; `doctor --json` lists every one (`settings[]`). |
| **Prechecks** | `up` refuses (exit 3) to boot with less than `SLIMDEV_MIN_FREE_GB` (6) free disk, or when host memory (`vm_stat`, 16 KB pages, plus swap) cannot fit the devices this call boots (`--ignore-memory` downgrades it to a warning; `SLIMDEV_MEM_CHECK=0` turns it off). An emulator that exits during launch fails the call at once with the end of its log, instead of after a 60 s adb wait. The adb (60 s), boot (300 s) and ready (120 s) waits scale with host load (1-minute load average per core, up to 8x, re-read while waiting); `SLIMDEV_BOOT_TIMEOUT_S` fixes the boot limit instead. A boot that does fail is stopped, and its record is kept until its qemu is verifiably gone. |
| **Golden snapshot** (opt-in) | `slimdev android bake [--webview]` cold-boots the slim AVD once as a writable instance, applies the guest settings (and disables the apps above), fills free guest memory with zeros and frees it, saves snapshot `slimdev_clean` and powers the guest off (~30 s; `emu kill` left this writable instance hanging until SIGKILL, ~65 s in all). The bake is writable, so its settings and disabled apps also stay in the AVD's data that cold boots start from; their originals are recorded and `--no-tweaks` / `--no-debloat` put them back per boot. `--wipe` starts the bake from the image's stock data; `android up --snapshot` loads it with `-read-only -snapshot slimdev_clean -no-snapshot-save`, so instances still share the AVD. Without a snapshot it cold-boots and says so. Measured 2026-11-23 (slim-atd, footprint 20 s after `--wait-ready`): cold boot 11–13 s / 1,233–1,265 MB; snapshot boot 4.8 s / 2,242 MB, 2,048 MB once free memory is zeroed before the save (the emulator loads the whole saved RAM image eagerly; `-feature OnDemandSnapshotLoad` hangs the load on macOS). Speed for ~0.8 GB: keep it for short-lived runs. |
| **Claims** | `up` claims the device for the calling agent **process** (Claude Code `CLAUDE_PID`, or Codex), so the claim survives `/clear`, is shared with subagents, and dies with the process. At a terminal you are the owner and can `--force` a device back. |
| **Enforcement** | A `PreToolUse` hook refuses any Bash / MCP call that names a device another live session holds: `adb -s`, `simctl <udid>`, `simctl … booted`, lone-emulator `adb`, `maestro` without `--device`, mobile-MCP ids; and calls that reach every device: Gradle `install*`/`connected*` without `ANDROID_SERIAL`, `xcodebuild test` without `id=`, `adb kill-server`, plus screenshots of an ATD emulator (always black). Only commands that act on a device count: an id in a file path (`$TMPDIR/slimdev/emulator-5558.log`), in a loop list or variable of a command that runs no device tool, or as an argument to readers like `rg`, `cat`, `ls`, `jq`, `echo`, is never refused. `SessionEnd` releases the session's claims and stops what it started. |
| **Reuse** | `up` adopts an idle, unclaimed, same-profile, same-device-type device before booting (0.3 s vs ~20 s). Unclaimed devices are stopped after `SLIMDEV_IDLE_TTL_MIN` (15). Claimed devices nobody has used for `SLIMDEV_CLAIMED_IDLE_TTL_MIN` (60 min; 0 = never) are released and stopped too — never one a running process names or one with a recent use. The reap is recorded in state (id, owner, reason, time) and the owner is told once, on its next device command: the hook adds it as context, or refuses with it when the command names the stopped device; slimdev's own commands print it. `doctor` lists claims unused for half that time. |
| **Inactive flag** | Every device carries a *last used* time: a running process naming it (`adb -s`, `maestro --device`, `xcodebuild`, `simctl`), an agent command the hook saw, a slimdev command, dashboard input, a claim, or the boot. Past `SLIMDEV_INACTIVE_MIN` (10) it is flagged **Inactive** in the dashboard, the menu bar and `slimdev ls`, claimed or not. Host CPU was measured and rejected as a signal: an idle `google_atd` emulator used 6–21 % of a core, a busy one 12–15 %. |
| **Always stoppable** | The dashboard and the menu bar offer Stop on every device, including ones slimdev did not start (with a confirmation) and emulators adb lost after a restart, which are found by their qemu process and stopped with SIGTERM, then SIGKILL. At a terminal: `slimdev down <id> --force`. A stop that cannot confirm the qemu exited keeps the record (marked `stopFailed`) and gc retries it. A slim qemu running with slimdev's own flags but no record (an orphan, as seen once under a load average of ~150) is taken back by gc as an unclaimed managed device, logged, and stopped by the idle TTL unless someone claims it. |
| **Dashboard** | `slimdev dash`: every booted device (slim or stock), owner, age, memory footprint, disk size, host headroom. *Processes* lists a device's processes by memory (iOS: phys_footprint via `simslim top`; Android: guest RSS). *Clean disk…* (iOS, yours or idle) shows `simslim disk-plan` per category and deletes only what you tick; the sim shuts down and boots again (~30 s). Both platforms stream live once you take control, with touch, keys and buttons — Android over the emulator's own gRPC bridge (~17 fps at 360 px), iOS over [serve-sim](https://github.com/EvanBacon/serve-sim)'s MJPEG + HID socket (≤30 fps). *Take over* moves a device from an agent to you — the agent is refused on its next call. |
| **Agent output** | `ls --json` (with `ramMb` configured and `guestRamMb` actually given per emulator), `doctor --json` (`{ok, checks[], settings[], avds[]}`: every AVD on the Mac audited for 16 KB page-size and Play Store images, RAM above 2 GB, a raised RAM floor, GPU mode, golden snapshot and its age), `measure --json` (host footprint per device plus guest `/proc/meminfo`). |
| **Input for agents** | `slimdev tap / swipe / type / button / shot <id> …` — one vocabulary for both platforms (0..1 coordinates), claim-checked. iOS input goes through serve-sim, so agents can drive a simulator without extra tools. |

## Things measured, not assumed (M4 Pro, 2026-09-28)

- **The ATD image draws no frames.** `adb screencap` and gRPC `streamScreenshot` return black on
  `google_atd` under `-gpu host`, `swiftshader_indirect` and `guest`, windowed-hidden or headless.
  View-hierarchy assertions still work; anything that needs pixels needs `--webview`.
- `google_apis` at the same slim flags: **3.6 GB** host footprint vs **2.0 GB** for ATD (2026-09; with
  `-memory` and the guest trims of 2026-11 it is 2.3 vs 1.3 GB idle, below).
- The emulator's gRPC bridge binds **every interface** and is unauthenticated unless started with
  `-grpc-use-token`; the token it expects is `grpc.token` in its discovery file
  (`~/Library/Caches/TemporaryItems/avd/running/pid_<pid>.ini`), not the console token. Its error
  messages echo the bearer token, so slimdev redacts them.
- Package-disabling (avdslim's approach) acts inside the guest and barely shrinks the host qemu
  process (78–213 MB measured then, 78 MB host / 131 MB guest on 2026-11-23). The launch flags are
  where the savings are; slimdev disables apps on `--webview` only, for the guest headroom.

## Compared with simfleet

[simfleet](https://github.com/entropyconquers/simfleet) is a React Native control plane (Metro
port lanes, an Expo build cache) over the same simslim, plus avdslim and scrcpy. What we took: the
per-session attribution and exclusive claims, and a dashboard. What we do differently: claims are
**enforced** by a hook instead of advisory, keyed on the agent process instead of a 30-min expiry,
the ATD image instead of package-disabling, the emulator's own gRPC instead of scrcpy, one binary
with no runtime dependencies, and nothing React Native.

## The menu-bar app

`/Applications/Slimdev.app` (built by `install.sh`: one Swift file, AppKit + WebKit, ~180 KB,
ad-hoc signed). The status item shows device count and memory; its menu lists every device and its
owner, boots new ones, and opens the dashboard in a WKWebView window. The window implements
`WKUIDelegate`: without it WebKit answers `confirm()` with `false` unseen, and *Take over* / *Stop*
did nothing. `slimdev dash` opens that
window through the `slimdev://dashboard` URL scheme (`--browser` for a browser tab). Any command that puts a
device to work (`up`, `claim`, `tap`/`swipe`/`type`/`button`/`shot`) starts the app in the
background if it is not running — the status item only, no window, no focus stolen — so an agent
starting work makes it visible. `SLIMDEV_NO_APP=1` turns that off. Closing the
window releases the web view, so its WebContent process exits and every stream stops; the app then
idles at ~31 MB.

What the dashboard costs, measured 2026-09-28 on an M4 Pro with four live devices (two of them
running a game), 30 s window after 10 s warm-up:

| | client CPU-s / 30 s | client memory | frames sent |
|---|---|---|---|
| Chromium tab | 18.5 | 1,103 MB (9 processes) | 1,135 |
| **Slimdev app** | **7.1** | **333 MB (4 processes)** | 482 |
| window hidden or minimized | — | — | **0** |

The server went from 7.1 to 2.5 CPU-s for the same streams once both stream readers stopped
re-copying their buffer on every network chunk (`src/bytes.ts`), and it stopped starving streams
once the ~2 s device refresh moved out of its event loop into a child `slimdev ls --json`: before
that, the iOS view ran at ~3 fps against the helper's ~50.

Stream budget: cards out of view and hidden windows stream nothing; the grid runs at 5 fps and the
card under the pointer (or focused, or mid-touch) at 30; Android RGB goes straight into a WebGL
texture; iOS JPEGs decode off the main thread at card size, one decode in flight.

## Server hygiene (2026-11-23)

The dashboard server was found spinning a full core for days: a viewer that closed while its
screen was still being set up left a capture running that nobody could stop, and a gRPC session to
an emulator that had exited stayed half-closed in the event loop. Now: a screen checks after every
await whether it was shut, a socket that closed during setup is never added, screens of devices
that are gone are stopped on the next refresh, gRPC sessions are destroyed (not gracefully closed)
on close / goaway / error, failing screenshot loops back off from 1.5 s to 30 s, and a CPU
self-watchdog exits the server when it burns over `SLIMDEV_CPU_WATCHDOG_PCT` (50) of a core for
5 min with no screen open (the menu-bar app starts a fresh one). gc runs in-process from the
snapshot the server already holds (a child only to stop a device), one `ps` replaces two, and with
no device and no window the refresh drops to every 60 s, waking at once when state.json changes.

## Configured vs actual guest RAM (measured 2026-11-23, emulator 36.6.11)

Without `-memory`, the emulator raises some images to a RAM floor of their own: every
`android-36.1` `google_apis` boot by an older slimdev logged "Increasing RAM size to 4096MB" over a
configured 2048, and cost ~3.8 GB. With `-memory 2048` (passed on every boot since 2026-11) the
same image runs at 2048 MB (`MemTotal` 1,971 MB, no such log line), so no older image is needed:
the `--webview` profile stays on android-36.1 (`SLIMDEV_ANDROID_GAPIS_API` picks another; a changed
image recreates the AVD). slimdev still reads that log line and shows both numbers (`ls --json`:
`ramMb`, `guestRamMb`; `doctor`; `measure`).

| Profile (cold boot, `--wait-ready`, footprint 20 s later) | Boot | Host footprint | Guest MemAvailable |
|---|---|---|---|
| `google_atd` API 36, 2048 MB | 11–13 s (30 s once, first boot after a config rewrite) | 1,233–1,265 MB | 944–981 MB |
| `google_atd` API 36, 1536 MB (`SLIMDEV_ANDROID_ATD_RAM_MB=1536`) | 11–13 s | 1,233–1,265 MB | 485–497 MB |
| `google_atd` from `--snapshot` | 4.8 s | 2,048 MB | 1,135 MB |
| `google_apis` 36.1, 2048 MB, all apps | 13.7 s | 2,303 MB | 697 MB |
| `google_apis` 36.1, 2048 MB, ~47 apps off | 26.0 s | 2,225 MB | 828 MB |

1536 MB on ATD boots and launches apps fine (three activities in 84–157 ms) but saves the host
nothing measurable and halves the guest's headroom, so 2048 stays the default. `-lowram` does not
make these guests report low-RAM (`ro.config.low_ram` unset); it is kept as harmless.

## Not yet

- iOS frames are full-resolution JPEGs (1206×2622, ~216 KB), and decoding them is now the largest
  client cost. serve-sim also serves H.264 (`stream.avcc`); feeding that to WebCodecs would move
  the decode to the hardware.
- Launch at login for the menu-bar app.
- `gc --disk`: delete slim sims not booted for N days and report unused simulator runtimes.
- A golden snapshot that loads lazily: the emulator's `OnDemandSnapshotLoad` hangs on macOS, so a
  snapshot boot pays for the whole saved RAM image up front.
- `android bake --webview` needs the AVD to itself; with another session's `--webview` emulator
  running it is refused.

## Layout

`mac/main.swift` the menu-bar app · `src/main.ts` CLI · `commands.ts` up/down/claim/gc/input · `servesim.ts` iOS stream + HID · `claims.ts` + `owner.ts` + `state.ts` who holds
what · `hook.ts` enforcement · `ios.ts` / `android.ts` drivers · `slim.ts` Android guest slimming · `grpc.ts` emulator client ·
`dash/` server + page · `skill/SKILL.md` the agent-facing guide.

### SimSlim.app, for simulator management

Cloning, renaming, erasing and deleting simulators are left to SimSlim's own app. When
`/Applications/SimSlim.app` exists, the dashboard header and the menu-bar menu offer **SimSlim ↗**.
It is not in the Homebrew formula (that is the CLI only); build it from the tag that matches the CLI:

```bash
brew install go
git clone --depth 1 --branch v0.11.0 https://github.com/mobai-app/simslim.git /tmp/simslim
make -C /tmp/simslim app && cp -R /tmp/simslim/build/SimSlim.app /Applications/
```

SimSlim does not know about slimdev claims: check the dashboard for who holds a device before you
erase or delete it.
