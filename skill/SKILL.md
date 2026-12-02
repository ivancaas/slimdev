---
name: slim-devices
description: Boot, claim and release low-memory iOS simulators and Android emulators with `slimdev` for automated testing, Maestro flows, screenshots or mobile MCP work. Use before touching any simulator or emulator, when running several devices in parallel, when a tool call was refused with "slimdev: … is claimed by", when a device uses too much RAM, or when choosing between the ATD and Google APIs Android images or the push-capable iOS profile.
---

# Slim devices

`slimdev` (on your `PATH`, usually `~/.local/bin/slimdev`) boots simulators and
emulators with the background services stripped out, and **claims each one for the agent session
that asked for it**. Device ids go to stdout, one per line, so `ID=$(slimdev android up)` works.

## The rule: use only the device you were given

```bash
ID=$(slimdev ios up)          # or: slimdev android up
# … every command names $ID explicitly: xcrun simctl … "$ID", adb -s "$ID" …, maestro --device "$ID"
slimdev down                   # stop what you hold when you are done
```

- A claim belongs to your Claude Code process. It survives `/clear`, subagents share it, and it
  ends when the session ends (SessionEnd releases it and stops the devices you started).
- A **PreToolUse hook refuses** any tool call that names a device another live session holds —
  `adb -s <theirs>`, `simctl … <their udid>`, `simctl … booted` while theirs is booted, `maestro`
  without `--device`, a mobile MCP call with their id. It also refuses calls that reach *every*
  device while another session holds one: Gradle `install*` / `connected*AndroidTest` without
  `ANDROID_SERIAL=<your id>`, `xcodebuild test` whose `-destination` has no `id=`, and
  `adb kill-server`. When refused, do not retry or work around it: boot your own with
  `slimdev … up`, or name your device.
- Never pass `booted` to simctl, and never run adb or maestro without naming the device. Run Gradle
  device tasks as `ANDROID_SERIAL=$ID ./gradlew connectedDebugAndroidTest`.
- Screenshots of a `google_atd` emulator are refused (by `slimdev shot` and the hook): they are
  black. Boot with `--webview` when you need pixels.
- The user can take a device from you in the dashboard. After that the hook refuses you on it;
  boot another.

## Commands

| Command | What it does |
|---|---|
| `slimdev ios up [--push] [--count N] [--new] [--wait-ready] [--ignore-memory]` | Reuse an idle slim sim or boot one; claim it; print the udid. `--wait-ready` returns only once installs and launches work. Refused (exit 3) when the disk has under `SLIMDEV_MIN_FREE_GB` (6) free, or host memory cannot fit the boot; `--ignore-memory` turns the memory refusal into a warning |
| `slimdev window <id>` | Open the native Simulator.app window of a held iOS device (`ios up --window` does it at boot). Android windows exist only via `android up --window`. In the window the user can drag an `.apk` (Android), `.app`/`.ipa` (iOS) to install, or an `.apns` file onto iOS to push |
| `slimdev android up [--webview] [--window] [--count N] [--new] [--wait-ready] [--snapshot] [--low-cpu] [--no-lowram] [--no-tweaks] [--no-debloat] [--ignore-memory]` | Same for emulators; prints `emulator-<port>`. A boot that fails (no disk, bad AVD) fails at once with the end of the emulator log |
| `slimdev android bake [--webview] [--no-debloat] [--wipe]` | Cold-boot the slim AVD once, apply the guest settings (and on `--webview` disable the unneeded apps), zero free memory and save a golden snapshot; `android up --snapshot` then boots from it in ~5 s instead of ~12–25 s, but costs ~0.8 GB more host memory (ATD: 2.0 vs 1.3 GB), so use it for short runs (still read-only, so instances share the AVD). Needs the AVD to itself; ~30 s. The bake's settings also stay in the AVD's data, so later cold boots start from them (`--no-tweaks` / `--no-debloat` undo them per boot from the recorded originals); `--wipe` starts the bake from stock data |
| `slimdev android slim <id> [--no-debloat]` / `android unslim <id\|avd>` | Slim an emulator slimdev did not boot (one you hold, or an unclaimed one, which becomes yours): the same guest settings, apps off on google_apis, memory trim; nothing in its config. The original settings and the disabled apps are recorded per AVD; `unslim <id>` puts them back and restores `config.ini.bak`, `unslim <avd>` only the config |
| `slimdev ls [--json] [--mine]` | Every booted device on the Mac (or only yours), who holds it, and when it was last used (`INACTIVE` past `SLIMDEV_INACTIVE_MIN`, 10). Also names devices slimdev did not start that sit idle past the TTL: tell the user, never stop them |
| `slimdev claim <id>` / `release <id\|all>` | Hold or let go of a device |
| `slimdev down [mine\|all\|<id>]` | Stop devices slimdev started (default for agents: `mine`) |
| `slimdev whoami` | Your owner identity and what you hold |
| `slimdev adopt <id>` | User only, at a terminal: put a device slimdev did not start on the idle timer |
| `slimdev doctor [--json]` / `version` | Tools, menu-bar app, disk, host memory, slim AVD settings (configured vs actual guest RAM), forgotten claims; the release and build commit |
| `slimdev tap <id> <x> <y>` | Tap. x/y are 0..1 of the screen (Android also takes pixels) |
| `slimdev swipe <id> <x1> <y1> <x2> <y2> [ms]` | Drag / scroll (default 300 ms) |
| `slimdev type <id> <text>` | Type into the focused field (US ASCII) |
| `slimdev button <id> <name>` | Android: home back recents power volup voldown enter. iOS: home lock siri |
| `slimdev shot <id> <file.png>` | Screenshot |
| `slimdev measure [--json]` | Host footprint per device, plus for emulators the configured / actual guest RAM and `/proc/meminfo` |
| `slimdev dash` | Opens the dashboard for the user in the Slimdev menu-bar app (`--browser` for a tab): live iOS + Android screens, owners, memory, take over |

The input commands work the same on both platforms and check the claim first, so they are the
safe way to drive a device — **including iOS, which simctl cannot tap**. iOS input goes through
[serve-sim](https://github.com/EvanBacon/serve-sim) (pinned 0.1.47, installed by `slimdev setup`
into `~/.cache/slimdev/serve-sim`; a helper per simulator that exits when the sim shuts down, and a
serve-sim helper already running for that simulator is reused). If you call `serve-sim` yourself, always pass
`-d <udid>`: without it the hook refuses the call while another session holds a booted sim.

`up` reuses a booted device slimdev started that nobody holds, before booting a new one; pass
`--new` when the test needs a device nobody has used. Unclaimed devices are stopped after
`SLIMDEV_IDLE_TTL_MIN` (15) minutes. Boot waits grow with host load (set `SLIMDEV_BOOT_TIMEOUT_S` to fix them);
an emulator whose record was lost is taken back by gc and reaped like any idle one. Reading device
logs (`$TMPDIR/slimdev/emulator-<port>.log`) is never refused, whoever holds the device.

"Last used" is the latest of: a running process that names the device (`adb -s <id>`,
`maestro --device <id>`, `xcodebuild … id=<id>`), a hook-seen or slimdev command on it, dashboard
input, a claim or release, the boot. A device you hold that shows `INACTIVE` in `slimdev ls` is one
you forgot: `slimdev down <id>` it. Devices slimdev did not start are stopped only by the user
(dashboard Stop, or `slimdev down <id> --force` at a terminal); an agent never stops them.

## Choosing flags

**iOS** — default is slim. `--push` only when the test needs push notifications (`apsd`),
universal links / associated domains (`swcd`) or StoreKit (`storekitd`). Broken in every slim
profile: in-Settings search; contact / photo / calendar pickers may misbehave — use a stock
simulator for those.

**Android** — default is `google_atd`: ~138 packages, minimal Play services, **AOSP WebView**, and
**it draws no frames** — `screencap`, Maestro screenshots, mobile-MCP screenshots and the dashboard
view are all black (measured 2026-09-28; every GPU mode). UI assertions through the view hierarchy
still work. Pass `--webview` (the `google_apis` image: Google WebView, full Play services, a real
picture) when the test needs a screenshot, renders web content that must match users', or needs
FCM / Play services. Cost: ~2.3 GB vs ~1.3 GB host footprint, idle (measured 2026-11-23).

Headless by default. `--window` only when the user asked to watch the device (it is never reused).

## Measured (M4 Pro, one device at a time, idle after settling)

| | Stock | Slim |
|---|---|---|
| iOS 26.4, iPhone 17 | 3.4 GB (4.6 GB first boot) | ~1.1 GB |
| Android 36 `google_atd`, 2 GB, headless | — | 1.3 GB idle cold boot (2.0 GB from `--snapshot`) |
| Android 36.1 `google_apis`, 2 GB, headless | 5.9 GB (8 GB, window) | 2.2–2.3 GB idle |

Measure iOS with `simslim measure <udid>`, Android with `footprint -p <qemu pid>` — never RSS.

## How it works

- iOS: `simslim` writes `launchctl disable` overrides inside the simulator (persistent on iOS
  18.5+). A new device boots stock once first (~2 min, once): slimming a never-booted device makes
  Spotlight leak ~700 MB/min.
- Android: `-read-only -no-snapshot -no-audio -no-boot-anim -gpu host -memory 2048 -lowram
  -camera-back none -camera-front none [-no-window]`, 2 cores, plus `-grpc <port> -grpc-use-token` —
  the gRPC bridge feeds the dashboard's live view and touch, and binds every interface, so it is
  never started without the token. Every boot also holds the slim AVD's config.ini to
  `hw.ramSize` / `vm.heapSize=256` / cameras, audio and d-pad off (original kept as `config.ini.bak`).
- After boot the guest gets: animation scales 0, at most 8 cached background processes, location,
  bluetooth and sync off, screen kept on, setup marked complete (`--webview`), background apps
  killed and the page cache dropped (as root). `--no-tweaks` (or `SLIMDEV_ANDROID_TWEAKS=0`) skips
  them — do that when the test checks animations. `-lowram` is an emulator flag: on these images the
  guest does not report itself low-RAM (`ro.config.low_ram` stays unset, checked 2026-11-23);
  `--no-lowram` (or `SLIMDEV_ANDROID_LOWRAM=0`) drops it.
- `--webview` guests also get ~47 apps no test needs disabled (`pm disable-user`: Assistant, YouTube,
  Maps, Photos, Gmail, TTS, printing, wallpapers, cell broadcast, …). Never disabled: Play services,
  WebView, Chrome, the Play Store, setup, launcher, dialer, contacts, messaging, camera, bluetooth.
  A cold boot pays ~12 s for it (a `--snapshot` boot nothing); `--no-debloat` (or
  `SLIMDEV_ANDROID_DEBLOAT=0`) keeps every app, e.g. when the test opens Maps or YouTube by intent.
  If the guest stops answering after it (a crash loop), the apps are enabled again and the boot goes on.
- `--low-cpu`: `-cores 2 -vsync-rate 30`, about a third less host CPU, choppier animation.
- Without `-memory` the emulator raises some images to a RAM floor of their own (android-36.1
  `google_apis` to 4096 MB: "Increasing RAM size to 4096MB" in its log); slimdev always passes
  `-memory`, so they run at the configured 2048. `slimdev ls --json` (`ramMb`, `guestRamMb`) and
  `slimdev doctor` show both when they differ.
- Settings come from the environment, else `~/.config/slimdev/defaults` (`KEY=VALUE` lines with the
  `SLIMDEV_*` names, `#` comments), else the built-in defaults; `slimdev doctor` prints the effective
  ones. Don't edit the user's defaults file; set an env var for your own command instead.
- `up`, `claim` and the input commands start the user's Slimdev menu-bar app in the background if
  it is closed (no window, no focus change), so the user sees your devices. Leave it running;
  `SLIMDEV_NO_APP=1` only for headless CI.
- State: `~/.cache/slimdev/state.json`, written under a lock.

## Troubleshooting

- **Refused with "claimed by …"**: another live session holds it. `slimdev ls` shows who. Boot your own.
- **A slim iOS sim grows past 2 GB**: `simslim top <udid> --json | head -30`. Spotlight at ~90% CPU
  means it was slimmed before its first stock boot. Repair: `simslim off <udid>`, idle a minute,
  `simslim on <udid>`.
- **`No space left on device`**: `xcrun simctl delete unavailable`; delete unused `slim-*` sims.
- **Emulator never boots**: `$TMPDIR/slimdev/emulator-<port>.log` (`up` prints its last lines when the emulator exits early).
- **`not enough host memory`** (exit 3): stop idle devices (`slimdev ls`, `slimdev down`), or tell the
  user; `--ignore-memory` only when they agree.
- **A device you hold shows `INACTIVE`**: you forgot it — `slimdev down <id>`. After
  `SLIMDEV_CLAIMED_IDLE_TTL_MIN` (240 = 4 h; 0 = never) with no command naming it, gc releases and
  stops it; your next device command then says so once ("emulator-5556 was stopped after 4h
  unused…"). Boot a new one; a device a running process uses is never stopped.
