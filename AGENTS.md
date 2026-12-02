# AGENTS.md — slimdev

Instructions for any coding agent (Claude Code, Cursor, Codex, …) and for humans. Read this first,
then `docs/DESIGN.md` for the design and the measurements behind it.

slimdev is a **macOS-only** CLI that boots low-memory iOS simulators and Android emulators, claims
each device for the agent session that asked for it, and shows every device in a live dashboard.
It is TypeScript compiled by Bun into one binary, plus an optional Swift menu-bar app.

## 0. Agent: installing for a user — follow this protocol

When the user asks you to install, set up or "get slimdev working", do these steps in order. **Do not
write anything outside this folder before step 3.**

1. **Check prerequisites** (§1). Run `uname -m`, `xcode-select -p`, `simslim version`,
   `ls "${ANDROID_HOME:-$HOME/Library/Android/sdk}"/{emulator,platform-tools,cmdline-tools/latest}`,
   `java -version`, `node --version`, and `bun --version` if building from source. Tell the user what is
   missing with the install command for each; only one platform (iOS or Android) is required.
2. **Tell the user, before doing it, that installing slimdev changes their user-level agent setup**,
   and ask which parts they want. Recommend all of them: slimdev works best when *every* agent session
   on the Mac boots devices through it and respects the others' claims. Show this list (drop the agents
   whose config dir does not exist):

   | Part | Files changed outside this folder | Installer flag to skip it |
   |---|---|---|
   | **Binary** (required) | `~/.local/bin/slimdev` (+ `slimdev.prev`), `~/.local/share/slimdev/`, `~/.cache/slimdev/` | — |
   | **Claude Code hooks** | `~/.claude/settings.json` gets a `PreToolUse` and a `SessionEnd` hook | `--no-hooks` |
   | **Claude Code instructions** | adds one line, `@SLIM-DEVICES.md`, to `~/.claude/CLAUDE.md`; adds `~/.claude/SLIM-DEVICES.md` | leave `claude` out of `--agents` |
   | **Cursor instructions** | `~/.cursor/rules/slim-devices.mdc` | leave `cursor` out of `--agents` |
   | **Codex instructions** | a marked block in `~/.codex/AGENTS.md` | leave `codex` out of `--agents` |
   | **Global skill** | `~/.agents/skills/slim-devices/`, linked from `~/.claude/skills/` and `~/.cursor/skills/` | installed with any agent's instructions |
   | **Menu-bar app** | `/Applications/Slimdev.app`, registers the `slimdev://` URL scheme | `--no-app` |
   | **PATH** | an `export PATH` line in `~/.zshrc` when `~/.local/bin` is not on `PATH` | answer no |

   Say that every agent file it replaces is backed up once as `<file>.pre-slimdev`, and that
   `./install.sh --uninstall` reverses it. Use your multiple-choice / question tool if you have one.
   **Wait for the answer.**
3. **Preview, then install what they chose.** The installer asks at a terminal; you run it without
   one, so pass the choices as flags. From a git checkout it builds from source (needs Bun); from a
   release folder it uses the prebuilt binary.

   ```bash
   ./install.sh --dry-run --yes --agents claude,cursor,codex   # show the user; only what they chose
   ./install.sh --yes --agents claude,cursor,codex             # add --no-hooks / --no-app as chosen
   ```
4. **Verify and report**: `slimdev doctor`, `command -v slimdev`, then a smoke test the user agrees to:
   `ID=$(slimdev android up) && slimdev ls && slimdev down "$ID"`. List every file you changed.
5. Tell them to **restart their agent sessions** (Claude Code, Cursor, Codex): user-level instructions,
   skills and hooks are read at session start.

## 1. Prerequisites

| Need | Why | Install / check |
|---|---|---|
| macOS on **Apple Silicon** | Android images are `arm64-v8a` only | `uname -m` → `arm64` |
| Xcode + an iOS simulator runtime | iOS simulators, `swiftc` for the menu-bar app | `xcode-select -p`; Xcode → Settings → Components |
| simslim | slims the iOS simulator | `brew install mobai-app/tap/simslim` |
| Android SDK: `emulator`, `platform-tools`, `cmdline-tools;latest` | Android emulators | Android Studio → SDK Manager. Default path `~/Library/Android/sdk`; else set `ANDROID_HOME` |
| Java | `sdkmanager` / `avdmanager` (Android Studio's bundled JBR is used when `java` is missing) | `java -version` |
| Node + npm (optional) | serve-sim, for the iOS live view and input | `node --version` |
| Bun ≥ 1.3 (source builds only) | build + tests | `brew install oven-sh/bun/bun` |

The Android system image (`system-images;android-36;google_atd;arm64-v8a`, or `google_apis` with
`--webview`) is downloaded on the first `slimdev android up`.

## 2. Build and install

Agents: follow §0 instead of running this directly — it changes user-level files.

```bash
bun install && bun run typecheck && bun test && bun run build   # the gate; CI runs the same
./dist/slimdev doctor                                           # try it without installing
./install.sh --from-source                                      # install your build (asks first)
```

`install.sh` swaps the binary atomically (the old one is kept as `slimdev.prev`), so running agent
sessions pick it up on their next call. `slimdev setup` adds the Claude Code hooks to every config dir
that exists (`$CLAUDE_CONFIG_DIR`, `~/.claude`) and installs serve-sim; `slimdev setup --remove` takes
out only slimdev's hook entries. `user-level/install.sh` installs and removes the always-on
instructions. `./install.sh --uninstall` runs both and removes the binary and the app.

serve-sim is pinned in `src/servesim.ts`; check upstream for a newer release before bumping it.

## 3. Use

```bash
ID=$(slimdev android up)        # or: slimdev ios up   — prints the device id on stdout
adb -s "$ID" install app.apk    # always name the device: adb -s, simctl <udid>, maestro --device
slimdev shot "$ID" screen.png   # tap / swipe / type / button / shot work on both platforms
slimdev down                    # stop what you hold
slimdev dash                    # dashboard: live screens, owners, memory, take over
slimdev --help                  # everything else, including SLIMDEV_* env vars
```

Rules for agents using devices are in `skill/SKILL.md` (the same file `setup` installs as a skill).
Key ones: use only the device you were given, never pass `booted` to simctl, never run adb or maestro
without naming the device. The default Android image (`google_atd`) **renders black screenshots**;
use `slimdev android up --webview` when you need pixels.

### Which agents are tracked

| Agent | Owner identity | Hook enforcement |
|---|---|---|
| Claude Code | its process (`CLAUDE_PID`) — survives `/clear`, shared with subagents | yes (`PreToolUse` refuses other sessions' devices) |
| Codex | its process (`CODEX_THREAD_ID`) | no hook installed by `setup` |
| Cursor, terminal, anything else | **you** (`human:<username>`) | none |

So under Cursor, every chat is the same owner and nothing blocks one chat from another's device.
Pass the device id explicitly anyway, and stop devices with `slimdev down <id>`.

## 4. Modify

Layout:

| Path | What |
|---|---|
| `src/main.ts` | CLI entry, usage text, `doctor`, arg parsing |
| `src/commands.ts` | `up` / `down` / `claim` / `release` / `gc` / input commands |
| `src/ios.ts`, `src/android.ts` | platform drivers (simslim + simctl; avdmanager + emulator) |
| `src/slim.ts` | Android guest slimming: settings with recorded originals, apps disabled on google_apis (`DEBLOAT`, `NEVER_DISABLE`), crash-loop guard, trims, the per-AVD record `android unslim` undoes from |
| `src/claims.ts`, `src/owner.ts`, `src/state.ts` | who holds what; state in `~/.cache/slimdev/state.json` under a lock |
| `src/hook.ts` | the Claude Code hook that refuses foreign devices |
| `src/grpc.ts` | hand-written emulator gRPC client (no npm deps) |
| `src/servesim.ts` | iOS stream + HID input via serve-sim |
| `src/dash/` | dashboard server, its pure policies (`policy.ts`: still-grab backoff, CPU watchdog) and single-page UI (embedded in the binary) |
| `src/setup.ts` | hook + skill installer (`setup`, `setup --remove`) |
| `mac/main.swift`, `mac/Info.plist` | the menu-bar app (one file, AppKit + WebKit) |
| `skill/SKILL.md` | agent-facing guide, embedded in the binary and installed by `setup` |
| `user-level/` | the always-on instructions per agent (`SLIM-DEVICES.md` for Claude Code, `slim-devices.mdc` for Cursor, `codex-AGENTS.md` for Codex) and `install.sh`, which installs them |
| `test/` | `bun test` suites |
| `install.sh`, `scripts/package.sh`, `.github/workflows/` | installer, release tarball, CI and release |
| `docs/DESIGN.md` | detailed behaviour and measurements |

Conventions:

- **No runtime npm dependencies.** Don't add packages; the binary must stay self-contained.
- Device ids go to **stdout**, one per line; all logs go to stderr via `log()` (`ID=$(slimdev … up)`
  depends on it).
- `run()` never throws on a non-zero exit; callers check `.code`. User-facing failures use `die()`.
- Platform-specific code stays in `ios.ts` / `android.ts`.
- When you change a command or a flag, update in the same change: the usage text in `src/main.ts`,
  `skill/SKILL.md`, `README.md` / `docs/DESIGN.md`, and the three files in `user-level/` (they say the same thing per agent).
- When you change claim or hook logic, add a case to `test/hook.test.ts`.

The loop after any change:

```bash
bun test && ./install.sh --from-source --yes   # reinstalls binary, hooks, skill and app
slimdev doctor
```

`bun run typecheck` (`bunx tsc --noEmit`, after `bun install` for `@types/bun` and `typescript`) is
clean; keep it that way. The gate is `bun install && bunx tsc --noEmit && bun test && bun run build`.

Pure logic goes where tests can reach it without a device: launch flags (`emulatorFlags`), AVD
config rewriting (`applyAvdConfig`), prechecks (`parseVmStat`, `memVerdict`, `diskShortage`), the
dashboard's backoff and CPU watchdog (`src/dash/policy.ts`), claimed-idle detection (`claimedIdle`),
reap notices (`reapNotice`, `hookOutput`), guest scripts and the app list (`src/slim.ts`), the
defaults file (`parseDefaults`). A new `SLIMDEV_*` setting goes in `SETTINGS` (`src/util.ts`): the
usage text, `doctor` and the defaults file all read that table.

A change to `skill/SKILL.md` reaches agents only after a reinstall (it is embedded in the binary).

## 5. Troubleshooting

- `slimdev: command not found` → add `~/.local/bin` to `PATH`.
- `doctor` says `emulator`/`avdmanager` missing → install the SDK packages, or set `ANDROID_HOME`.
- Emulator never boots → `$TMPDIR/slimdev/emulator-<port>.log`.
- Refused with "claimed by …" → another live session holds it; `slimdev ls`, then boot your own.
- iOS sim grows past 2 GB, `No space left on device`, other cases → `skill/SKILL.md` § Troubleshooting.
