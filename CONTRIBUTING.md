# Contributing to slimdev

Thanks for helping. slimdev is a small, dependency-free tool, and the aim is to keep it that way:
one binary, measured claims, and no surprises on the user's Mac.

## Before you start

- **Bugs:** open an issue with the output of `slimdev doctor` and `slimdev --version`, your Mac
  model and macOS version, and the exact command that failed. Emulator logs live in
  `$TMPDIR/slimdev/emulator-<port>.log`.
- **Features:** open an issue first so we can agree on the shape before you write code.
- **Security problems:** do not open a public issue; see [SECURITY.md](SECURITY.md).

## Development setup

You need an Apple Silicon Mac, [Bun](https://bun.sh) ≥ 1.3, and Xcode command-line tools. A device
is not needed for the test suite; Xcode, simslim and the Android SDK are needed to try real boots.

```bash
git clone https://github.com/ivancaas/slimdev && cd slimdev
bun install                 # dev dependencies only (types, TypeScript)
bun run typecheck           # tsc --noEmit, must be clean
bun test                    # never touches ~/.cache/slimdev or your defaults file
bun run build               # dist/slimdev, one self-contained binary
./dist/slimdev doctor       # try it without installing anything
```

`./install.sh --from-source` installs your build to `~/.local/bin` and (if you agree at the prompts)
wires the Claude Code hooks and the menu-bar app. Re-run it after every change you want to try for
real: it swaps the binary atomically, so running agent sessions pick it up on their next call.

## Where things live

| Path | What |
|---|---|
| `src/main.ts` | CLI entry, usage text, `doctor`, argument parsing |
| `src/commands.ts` | `up` / `down` / `claim` / `release` / `gc` / input commands |
| `src/ios.ts`, `src/android.ts` | platform drivers (simslim + simctl; avdmanager + emulator) |
| `src/slim.ts` | Android guest slimming and the record `android unslim` restores from |
| `src/claims.ts`, `src/owner.ts`, `src/state.ts` | who holds what; state in `~/.cache/slimdev/state.json` under a lock |
| `src/hook.ts` | the Claude Code `PreToolUse` hook that refuses other sessions' devices |
| `src/grpc.ts` | hand-written emulator gRPC client |
| `src/servesim.ts` | iOS live view and input through serve-sim |
| `src/dash/` | dashboard server, its pure policies and the single-page UI (embedded in the binary) |
| `src/setup.ts` | hook and skill installer (`slimdev setup`, `slimdev setup --remove`) |
| `mac/` | the menu-bar app (one Swift file, AppKit + WebKit) |
| `skill/SKILL.md` | agent-facing guide, embedded in the binary |
| `user-level/` | always-on instructions for Claude Code, Cursor and Codex, and their installer |
| `test/` | `bun test` suites |

## Rules of the codebase

- **No runtime npm dependencies.** The binary must stay self-contained. Dev dependencies are fine.
- **stdout carries device ids only**, one per line; every log goes to stderr through `log()`.
  Scripts rely on `ID=$(slimdev android up)`.
- `run()` never throws on a non-zero exit; callers check `.code`. User-facing failures use `die()`.
- Platform code stays in `ios.ts` / `android.ts`. Pure logic (flags, config rewriting, prechecks,
  policies) goes where a test can reach it without a device.
- A new `SLIMDEV_*` setting goes in the `SETTINGS` table in `src/util.ts`; the usage text, `doctor`
  and the defaults file all read from it.
- **Claim or hook logic changes need a case in `test/hook.test.ts`.** A false refusal breaks an
  agent's unrelated work; a missed one lets two agents share a device.
- **Changing a command or flag?** Update, in the same pull request: the usage text in
  `src/main.ts`, `skill/SKILL.md`, `README.md`, and the three files in `user-level/`.
- **Numbers are measured, not guessed.** If you change a memory or timing claim in the docs, say in
  the PR how you measured it (Mac model, command, `slimdev measure` output).

## Pull requests

1. Fork, branch from `main`, keep the change focused.
2. Run the gate: `bun install && bun run typecheck && bun test && bun run build`. CI runs the same,
   plus a build of the menu-bar app and `shellcheck`.
3. Add a line to the `Unreleased` section of [CHANGELOG.md](CHANGELOG.md) for anything a user
   would notice.
4. Describe what you tested on a real device, if anything; say so plainly if you could not.

## Releasing (maintainers)

1. Move the `Unreleased` entries in `CHANGELOG.md` under the new version and bump `version` in
   `package.json` and `CFBundleShortVersionString` in `mac/Info.plist`.
2. Tag `vX.Y.Z` and push the tag. The `release` workflow builds the binary and the app, and attaches
   `slimdev-X.Y.Z-macos-arm64.tar.gz` and its `.sha256` to a GitHub release.
3. Once a Homebrew tap exists: update `url` and `sha256` in `packaging/homebrew/slimdev.rb` and copy
   it to the tap repository.

## Code of conduct

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
