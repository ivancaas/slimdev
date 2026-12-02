# Slim devices — iOS simulators and Android emulators

Never boot a stock simulator or emulator for automated work (tests, Maestro, screenshots,
mobile MCP). Boot through `slimdev`; it prints the device id to target.

- `slimdev ios up` — slim sim (~1.1 GB vs ~3.4 GB). Add `--push` only when the test needs push or universal links.
- `slimdev android up` — headless `google_atd` (~1.3 GB). Add `--webview` when the test depends
  on Google's WebView or Play services; `--window` only when the user wants to watch.
- Android boots with animations off; pass `--no-tweaks` when the test checks animations. `--webview` also disables
  ~47 apps no test needs (Assistant, YouTube, Maps…; never Play services, WebView, Chrome, Play Store); `--no-debloat`
  when the test opens one of them. A claimed device unused for 4 h is stopped; slimdev tells you on your next call.
- One device per parallel agent; `slimdev down <id>` what you booted. Never stop devices you did not start.
- Flags, what breaks, troubleshooting: the `slim-devices` skill.

Details: ~/.agents/skills/slim-devices/SKILL.md
