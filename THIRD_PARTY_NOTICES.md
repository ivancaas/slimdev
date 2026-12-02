# Third-party notices

slimdev contains no third-party source code. Its compiled binary has no runtime npm dependencies.
It runs, or installs on first use, the following tools, which keep their own licenses:

| Tool | License | How slimdev uses it |
|---|---|---|
| [simslim](https://github.com/mobai-app/simslim), Copyright (c) 2026 Interlap | MIT | external command for iOS simulator slimming; installed by the user (Homebrew) |
| [serve-sim](https://github.com/EvanBacon/serve-sim) | Apache-2.0 | iOS live view and input; a pinned version is installed with npm into `~/.cache/slimdev/serve-sim` |
| Android SDK tools (`emulator`, `adb`, `sdkmanager`, `avdmanager`) | Android SDK License | external commands; installed by the user. `slimdev android up` accepts the SDK licences for the system images it downloads, and says so |
| Xcode (`simctl`, `swiftc`) | Apple | external commands; installed by the user |

Design ideas were taken, with thanks, from [simfleet](https://github.com/entropyconquers/simfleet)
(MIT, Copyright (c) 2026 Vishesh Raheja) and [avdslim](https://github.com/kdbhalala/avdslim)
(MIT, Copyright (c) 2026 Krunal Bhalala).
