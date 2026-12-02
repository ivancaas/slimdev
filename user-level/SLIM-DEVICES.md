# Slim devices — iOS simulators and Android emulators

Never boot a stock simulator or emulator for automated work (tests, Maestro, screenshots,
mobile MCP). Boot through `slimdev`; it prints the device id to target, and
**claims that device for your session**.

- `slimdev ios up` — slim sim (~1.1 GB vs ~3.4 GB). Add `--push` only when the test needs push or universal links.
- `slimdev android up` — headless `google_atd` (~1.3 GB). **It draws no frames**: screenshots are black. Add
  `--webview` (`google_apis`, ~2.3 GB) when the test needs a screenshot, Google's WebView or Play services;
  `--window` only when the user wants to watch.
- Android boots with animations off; pass `--no-tweaks` when the test checks animations. `--webview` also disables
  ~47 apps no test needs (Assistant, YouTube, Maps…; never Play services, WebView, Chrome, Play Store); `--no-debloat`
  when the test opens one of them. A claimed device unused for 1 h is stopped; slimdev tells you on your next call.
- Use only the id you were given, and name it in every command (`adb -s`, `simctl <udid>`, `maestro --device`);
  never `simctl … booted`; Gradle device tasks as `ANDROID_SERIAL=$ID ./gradlew …`. A hook refuses calls on devices other sessions hold: when refused, boot your own.
- `slimdev down` when done (stops what you hold). `slimdev ls` shows every device and its owner.
- Flags, what breaks, troubleshooting: the `slim-devices` skill. Dashboard for the user: `slimdev dash`.
