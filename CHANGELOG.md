# Changelog

All notable changes to slimdev are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## Unreleased

## 2.0.0 — first public release

- Slim iOS simulators (through simslim) and Android emulators (`google_atd`, headless; `google_apis`
  with `--webview`), at about a third of stock memory.
- Per-session device claims, enforced in Claude Code by a `PreToolUse` hook; released when the
  session ends.
- Reuse of idle devices, idle and claimed-idle reaping, an *Inactive* flag, and Stop for any device.
- Live dashboard and menu-bar app with screens, touch and keys for both platforms.
- One input vocabulary for agents on both platforms: `tap`, `swipe`, `type`, `button`, `shot`.
- `doctor`, `measure` and `ls` with `--json` output for agents.
- Installer that downloads a release or builds from source, asks before changing any agent
  configuration, and uninstalls cleanly.
