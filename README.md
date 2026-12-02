# slimdev

**Run several iOS simulators and Android emulators on one Mac at about a third of the usual
memory, and stop AI coding agents working in parallel from using each other's devices.**

[![CI](https://github.com/ivancaas/slimdev/actions/workflows/ci.yml/badge.svg)](https://github.com/ivancaas/slimdev/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![macOS on Apple Silicon](https://img.shields.io/badge/macOS-Apple%20Silicon-lightgrey)

```bash
ID=$(slimdev android up)       # boot (or reuse) a slim emulator; it is now yours
adb -s "$ID" install app.apk
slimdev down "$ID"             # stop it (agents: `slimdev down` stops all they hold)
slimdev dash                   # every device on the Mac, live
```

## Why

If you run several agents at once (Claude Code, Cursor, Codex), each one wants a device for tests,
Maestro flows or screenshots. Stock devices make that painful:

- **Memory.** A stock iOS simulator idles at ~3.4 GB; a stock Android emulator with Google APIs at
  ~5.9 GB. Three or four of them and the Mac is swapping.
- **Collisions.** Agents grab "the booted simulator" or "the only emulator". Two sessions install
  different builds on the same device, tap each other's screens, or one shuts down the device the
  other is testing on. The failures look like flaky tests.
- **Leftovers.** Devices booted by finished sessions keep running and keep eating memory.

## What it does

| | |
|---|---|
| **Slim devices** | iOS ~1.1 GB instead of ~3.4 GB (background daemons disabled through [simslim](https://github.com/mobai-app/simslim)). Android ~1.3 GB headless (`google_atd`), or ~2.3 GB with Google APIs (`--webview`), instead of ~5.9 GB. |
| **One device per agent** | `slimdev … up` boots or reuses a device and *claims* it for the session that asked. In Claude Code a hook refuses any command aimed at a device another live session holds. |
| **Automatic cleanup** | A session's devices are released and stopped when it ends; unclaimed devices stop after 15 minutes idle. Reusing an idle device takes 0.3 s instead of a ~20 s boot. |
| **Dashboard and menu bar** | Every device on the Mac, who holds it, its memory, live screens with touch and keys, *Take over* to grab a device from an agent, and *Stop* for any device, even ones slimdev did not start. |
| **Same commands on both platforms** | `slimdev tap / swipe / type / button / shot` drive iOS and Android alike, so agents can operate an iOS simulator without extra tools. |
| **Agents know how to use it** | The installer can add always-on instructions and a skill for Claude Code, Cursor and Codex, so agents boot slim devices and clean up without being told each time. |

<!-- TODO: add a screenshot of the dashboard: docs/dashboard.png -->

Measured on an M4 Pro, one idle device at a time; numbers and method in
[docs/DESIGN.md](docs/DESIGN.md).

## Requirements

- A Mac with **Apple Silicon** (the Android images slimdev uses are arm64), macOS 14 or later.
- **For iOS:** Xcode with an iOS simulator runtime, and [simslim](https://github.com/mobai-app/simslim)
  (`brew install mobai-app/tap/simslim`).
- **For Android:** the Android SDK with `emulator`, `platform-tools` and `cmdline-tools;latest`
  (Android Studio → SDK Manager; `ANDROID_HOME` if it is not in `~/Library/Android/sdk`), and a
  Java runtime for `sdkmanager` (Android Studio's bundled one is found automatically). The system
  image is downloaded on the first `slimdev android up`.
- **Optional:** Node.js, for the live iOS view in the dashboard ([serve-sim](https://github.com/EvanBacon/serve-sim)
  is installed on first use).

You need only one platform: an iOS-only or Android-only setup works.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/ivancaas/slimdev/main/install.sh | bash
```

The installer downloads the latest release, checks its checksum, puts `slimdev` in `~/.local/bin`,
then **asks before each change outside that folder**:

| Part | What it changes |
|---|---|
| Claude Code hooks | adds a `PreToolUse` hook (enforces claims) and a `SessionEnd` hook (frees a session's devices) to `~/.claude/settings.json` |
| Always-on agent instructions | Claude Code: adds `@SLIM-DEVICES.md` to `~/.claude/CLAUDE.md`. Cursor: a user rule. Codex: a marked block in `~/.codex/AGENTS.md`. They apply to every project on the Mac. |
| Menu-bar app | `/Applications/Slimdev.app` and the `slimdev://` URL scheme |
| PATH | an `export PATH` line in `~/.zshrc` if `~/.local/bin` is not on your `PATH` |

Every agent file it replaces is backed up once as `<file>.pre-slimdev`. Useful options:
`--dry-run` shows what would change, `--yes` accepts every default, `--no-hooks`, `--no-app`,
`--agents claude,cursor` picks the agents, `--version v2.0.0` pins a release. Restart your agent
sessions afterwards: they read instructions and hooks at start.

Prefer to read the script first? Download it, read it, then run `bash install.sh --dry-run`.

**From source:** `git clone https://github.com/ivancaas/slimdev && cd slimdev && ./install.sh --from-source`
(needs [Bun](https://bun.sh) ≥ 1.3).

**Let an agent do it:** open a clone in Claude Code, Cursor or Codex and say *"install slimdev"*. It
follows [AGENTS.md](AGENTS.md): checks prerequisites and asks which parts you want before it writes
anything.

### Uninstall

```bash
curl -fsSL https://raw.githubusercontent.com/ivancaas/slimdev/main/install.sh | bash -s -- --uninstall
```

It removes the binary, the hooks (only slimdev's entries), the agent instructions, the skill and the
app, and asks before stopping devices or deleting `~/.cache/slimdev`. Slim AVDs and simulators are
kept; delete them with `avdmanager delete avd -n <name>` / `xcrun simctl delete <udid>`.

## Quick start

```bash
slimdev doctor                 # what is installed, what is missing
ID=$(slimdev ios up)           # a slim iPhone simulator, claimed for you; prints its udid
xcrun simctl install "$ID" MyApp.app
slimdev tap "$ID" 0.5 0.9      # coordinates are 0..1 of the screen
slimdev shot "$ID" screen.png
slimdev down "$ID"

ID=$(slimdev android up --webview)   # Google APIs image, draws real frames
slimdev ls                     # every device, its owner and when it was last used
slimdev --help                 # every command, flag and SLIMDEV_* setting
```

Always name the device: `adb -s "$ID"`, `xcrun simctl … "$ID"`, `maestro --device "$ID"`,
`ANDROID_SERIAL="$ID" ./gradlew connectedDebugAndroidTest`. Never `simctl … booted`.

## How claims work

- `up` claims the device for the **agent process** that called it (Claude Code or Codex), so the
  claim survives `/clear`, is shared with that session's subagents, and ends when the process exits.
  At a terminal you are the owner, and `--force` lets you take a device back.
- In **Claude Code**, a `PreToolUse` hook refuses commands that name a device another live session
  holds (`adb -s`, `simctl <udid>`, `simctl … booted`, `maestro` without `--device`, mobile-MCP
  calls), and commands that reach every device (Gradle device tasks without `ANDROID_SERIAL`,
  `xcodebuild test` without an `id=` destination, `adb kill-server`).
- **Cursor** has no hook: every chat counts as you, so pass the device id explicitly and stop only
  what you started. **Codex** sessions get their own claims but no hook.
- Claims are a **guardrail against accidents between cooperating agents, not a security boundary.**
  A process that wants to reach a device can.

## Configuration

Every setting is a `SLIMDEV_*` environment variable, or a `KEY=VALUE` line in
`~/.config/slimdev/defaults`. `slimdev --help` lists them; `slimdev doctor` shows the ones you
changed and where they came from. The most useful:

| Setting | Default | |
|---|---|---|
| `SLIMDEV_IDLE_TTL_MIN` | 15 | stop unclaimed devices idle this long |
| `SLIMDEV_CLAIMED_IDLE_TTL_MIN` | 240 | release and stop claimed devices nobody used this long (0 = never) |
| `SLIMDEV_IOS_DEVICE` | `iPhone 17` | simulator device type |
| `SLIMDEV_NO_APP` | — | `1`: never start the menu-bar app (CI) |

## Limits

- Apple Silicon only.
- The default Android image (`google_atd`) **draws no frames**: screenshots are black. View-hierarchy
  assertions still work. Use `slimdev android up --webview` when you need pixels.
- Slim iOS simulators break in-Settings search, and contact / photo / calendar pickers may misbehave;
  `--push` keeps push notifications, universal links and StoreKit.
- Claim enforcement needs Claude Code; see above.

## Documentation

- [docs/DESIGN.md](docs/DESIGN.md): every feature in detail, and the measurements behind the defaults
- [skill/SKILL.md](skill/SKILL.md): the guide agents read
- [AGENTS.md](AGENTS.md): instructions for coding agents working on or installing slimdev
- [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md)

## Acknowledgements

slimdev stands on other people's work:

- [simslim](https://github.com/mobai-app/simslim) (MIT) does the iOS slimming; slimdev runs it as
  an external tool. Its SimSlim.app, if installed, opens from the dashboard for cloning, erasing and
  deleting simulators ([how to build it](docs/DESIGN.md#simslimapp-for-simulator-management)).
- [serve-sim](https://github.com/EvanBacon/serve-sim) (Apache-2.0) by Evan Bacon streams iOS
  simulator screens and takes their input; slimdev installs a pinned version on first use.
- [simfleet](https://github.com/entropyconquers/simfleet) (MIT) inspired the per-session device
  attribution and the dashboard.
- [avdslim](https://github.com/kdbhalala/avdslim) (MIT) showed the Android guest-side slimming
  approach that `slimdev android slim` follows.

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE)
