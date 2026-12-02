#!/usr/bin/env bash
# slimdev installer.
#
#   curl -fsSL https://raw.githubusercontent.com/ivancaas/slimdev/main/install.sh | bash
#   ./install.sh                 from a release folder (prebuilt) or a git checkout (builds with Bun)
#
# Options:
#   --yes              accept every default without asking (hooks, agent instructions, app)
#   --no-hooks         do not add the Claude Code hooks (claims are then advisory)
#   --agents LIST      always-on instructions for: claude,cursor,codex | all | none
#   --no-app           do not install the Slimdev menu-bar app
#   --from-source      build with Bun even when a prebuilt binary is next to this script
#   --configure        keep the installed binary (e.g. from Homebrew); only hooks, agents, app
#   --version vX.Y.Z   release to download (default: latest)
#   --prefix DIR       where the binary goes (default: ~/.local, binary in DIR/bin)
#   --dry-run          say what would change, change nothing
#   --uninstall        remove everything slimdev installed
#
# Nothing outside the install prefix and ~/.cache/slimdev is changed without asking first (or
# --yes). Every agent file that is replaced is backed up once as <file>.pre-slimdev.
set -euo pipefail

REPO="${SLIMDEV_REPO:-ivancaas/slimdev}"
PREFIX="$HOME/.local"
APP_DIR="${SLIMDEV_APP_DIR:-/Applications}"
yes=0 hooks=ask agents=ask app=ask from_source=0 configure=0 version=latest dry=0 uninstall=0

die() { printf 'slimdev install: %s\n' "$*" >&2; exit 1; }
say() { printf '==> %s\n' "$*" >&2; }
note() { printf '    %s\n' "$*" >&2; }
run() { if [ "$dry" = 1 ]; then note "would run: $*"; else "$@"; fi; }

orig_args=("$@")
while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) yes=1 ;;
    --no-hooks) hooks=no ;;
    --agents) [ $# -ge 2 ] || die "--agents needs a value"; agents="$2"; shift ;;
    --agents=*) agents="${1#*=}" ;;
    --no-app) app=no ;;
    --from-source) from_source=1 ;;
    --configure) configure=1 ;;
    --version) [ $# -ge 2 ] || die "--version needs a value"; version="$2"; shift ;;
    --version=*) version="${1#*=}" ;;
    --prefix) [ $# -ge 2 ] || die "--prefix needs a value"; PREFIX="$2"; shift ;;
    --prefix=*) PREFIX="${1#*=}" ;;
    --dry-run) dry=1 ;;
    --uninstall) uninstall=1 ;;
    -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]:-$0}" 2>/dev/null | sed 's/^# \{0,1\}//' || true; exit 0 ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
  shift
done
BIN="$PREFIX/bin/slimdev"
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister

# Questions go to the terminal even under `curl … | bash`, where stdin is the script itself.
tty_ok() { [ -r /dev/tty ] && [ -w /dev/tty ] && (: </dev/tty) 2>/dev/null; }
ask() { # ask "Question?" y|n  -> status 0 for yes; without a terminal the default is taken
  local q="$1" def="$2" a hint="[Y/n]"
  if [ "$yes" = 1 ] || ! tty_ok; then [ "$def" = y ]; return; fi
  [ "$def" = n ] && hint="[y/N]"
  printf '%s %s ' "$q" "$hint" >/dev/tty
  read -r a </dev/tty || a=""
  a="$(printf '%s' "$a" | tr '[:upper:]' '[:lower:]')"
  [ -z "$a" ] && a="$def"
  [ "$a" = y ] || [ "$a" = yes ]
}

[ "$(uname -s)" = Darwin ] || die "slimdev runs on macOS only."
[ "$(uname -m)" = arm64 ] || die "slimdev needs an Apple Silicon Mac (the Android images it uses are arm64)."

here=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; fi

# ------------------------------------------------------------------------------------ uninstall
if [ "$uninstall" = 1 ]; then
  say "Uninstalling slimdev"
  if [ -x "$BIN" ]; then
    if ask "Stop every device slimdev started (other agent sessions' too)?" y; then run "$BIN" down all --force || true; fi
    run "$BIN" dash --stop || true
    run "$BIN" setup --remove || true
  fi
  ul=""
  for c in "$here/user-level/install.sh" "$here/share/user-level/install.sh" "$PREFIX/share/slimdev/user-level/install.sh"; do
    [ -f "$c" ] && { ul="$c"; break; }
  done
  if [ -n "$ul" ]; then
    if [ "$dry" = 1 ]; then bash "$ul" --uninstall --all --dry-run; else bash "$ul" --uninstall --all; fi
    run rm -rf "$HOME/.agents/skills/slim-devices"
  fi
  [ "$dry" = 1 ] || pkill -x Slimdev 2>/dev/null || true
  if [ -d "$APP_DIR/Slimdev.app" ]; then
    run "$LSREGISTER" -u "$APP_DIR/Slimdev.app" || true
    run rm -rf "$APP_DIR/Slimdev.app"
  fi
  run rm -f "$BIN" "$BIN.prev"
  run rm -rf "$PREFIX/share/slimdev"
  if [ -d "$HOME/.cache/slimdev" ] && ask "Delete slimdev's state and logs in ~/.cache/slimdev?" y; then run rm -rf "$HOME/.cache/slimdev"; fi
  note "Kept: AVDs named slim-* (avdmanager delete avd -n <name>), ~/.config/slimdev/defaults,"
  note "simslim, and any *.pre-slimdev backups. Restart your agent sessions."
  say "slimdev uninstalled"
  exit 0
fi

# ------------------------------------------------------------------------------- get a binary
if [ "$configure" = 0 ] && { [ -z "$here" ] || { [ ! -f "$here/bin/slimdev" ] && [ ! -f "$here/src/main.ts" ]; }; }; then
  # Run through curl: download the release, verify it, and hand over to the installer inside it.
  command -v curl >/dev/null || die "curl not found"
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
  if [ "$version" = latest ]; then base="https://github.com/$REPO/releases/latest/download"
  else base="https://github.com/$REPO/releases/download/$version"; fi
  asset="slimdev-macos-arm64.tar.gz"
  say "Downloading $asset ($version) from github.com/$REPO"
  curl -fsSL --retry 3 -o "$tmp/$asset" "$base/$asset" || die "download failed: $base/$asset"
  curl -fsSL --retry 3 -o "$tmp/$asset.sha256" "$base/$asset.sha256" || die "checksum download failed"
  (cd "$tmp" && shasum -a 256 -c "$asset.sha256" >/dev/null) || die "checksum mismatch for $asset"
  tar -xzf "$tmp/$asset" -C "$tmp"
  bash "$tmp/slimdev/install.sh" "${orig_args[@]+"${orig_args[@]}"}"
  exit $?
fi

if [ "$configure" = 1 ]; then
  [ -x "$BIN" ] || die "--configure: no slimdev at $BIN (pass --prefix)"
  [ -n "$here" ] && [ -f "$here/user-level/install.sh" ] || die "--configure must run from a slimdev folder"
  src_bin="$BIN"; app_src=""; [ -d "$here/Slimdev.app" ] && app_src="$here/Slimdev.app"
elif [ -f "$here/bin/slimdev" ] && [ "$from_source" = 0 ]; then
  src_bin="$here/bin/slimdev"; app_src="$here/Slimdev.app"; [ -d "$app_src" ] || app_src=""
else
  [ -f "$here/src/main.ts" ] || die "--from-source needs a git checkout of slimdev"
  command -v bun >/dev/null || die "building from source needs Bun (brew install oven-sh/bun/bun), or install a release instead"
  say "Building from source"
  (cd "$here" && bun install --frozen-lockfile >/dev/null && bun test && bun run build)
  src_bin="$here/dist/slimdev"; app_src=""
fi

if [ "$configure" = 1 ]; then :
elif [ "$dry" = 1 ]; then say "Installing $BIN"; note "would copy $src_bin -> $BIN"
else
  say "Installing $BIN"
  mkdir -p "$PREFIX/bin"
  # Keep one previous build for rollback; replace atomically so running hooks keep the old inode.
  if [ -e "$BIN" ] && ! cmp -s "$BIN" "$src_bin" && ! cmp -s "$BIN" "$BIN.prev"; then cp "$BIN" "$BIN.prev"; fi
  cp "$src_bin" "$BIN.new" && chmod 755 "$BIN.new"
  xattr -d com.apple.quarantine "$BIN.new" 2>/dev/null || true
  mv "$BIN.new" "$BIN"
  # The agent instructions and their installer, kept for --uninstall and for later re-runs.
  mkdir -p "$PREFIX/share/slimdev"
  rm -rf "$PREFIX/share/slimdev/user-level" "$PREFIX/share/slimdev/skill"
  cp -R "$here/user-level" "$here/skill" "$PREFIX/share/slimdev/"
fi
note "slimdev $("$src_bin" --version 2>/dev/null || echo '')"

# ------------------------------------------------------------------------------ prerequisites
say "Checking prerequisites"
missing_brew=()
if xcode-select -p >/dev/null 2>&1 && xcrun simctl help >/dev/null 2>&1; then note "Xcode: ok"
else note "Xcode: missing — install Xcode from the App Store for iOS simulators"; fi
if command -v simslim >/dev/null; then note "simslim: ok"
else note "simslim: missing (slims iOS simulators)"; missing_brew+=(mobai-app/tap/simslim); fi
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
if [ -x "$sdk/emulator/emulator" ] && [ -x "$sdk/cmdline-tools/latest/bin/avdmanager" ]; then note "Android SDK: ok ($sdk)"
else note "Android SDK: emulator or cmdline-tools;latest not found in $sdk — Android Studio → SDK Manager, or set ANDROID_HOME"; fi
if command -v npm >/dev/null; then note "Node/npm: ok"
else note "Node/npm: missing (only needed for the iOS live view in the dashboard)"; missing_brew+=(node); fi
if [ ${#missing_brew[@]} -gt 0 ] && command -v brew >/dev/null; then
  if ask "Install ${missing_brew[*]} with Homebrew now?" y; then run brew install "${missing_brew[@]}"; fi
fi

# --------------------------------------------------------------------------- Claude Code hooks
if [ "$hooks" = ask ]; then
  if [ -d "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" ]; then
    say "Claude Code hooks"
    note "A PreToolUse hook refuses commands aimed at a device another session holds, and a SessionEnd"
    note "hook frees a session's devices. Written to ~/.claude/settings.json (backed up as settings.json.pre-slimdev)."
    if ask "Add the Claude Code hooks?" y; then hooks=yes; else hooks=no; fi
  else
    hooks=no
  fi
fi
setup_args=()
[ "$hooks" = yes ] || setup_args+=(--no-hooks)
[ "$dry" = 1 ] && setup_args+=(--dry-run)
run_bin="$BIN"; [ "$dry" = 1 ] && run_bin="$src_bin"   # a dry run installed nothing yet
"$run_bin" setup "${setup_args[@]+"${setup_args[@]}"}" --bin "$BIN" || note "setup reported a problem; run: slimdev doctor"

# ---------------------------------------------------------------- always-on agent instructions
if [ "$agents" = ask ]; then
  found=()
  [ -d "$HOME/.claude" ] && found+=(claude)
  [ -d "$HOME/.cursor" ] && found+=(cursor)
  [ -d "$HOME/.codex" ] && found+=(codex)
  agents=none
  if [ ${#found[@]} -gt 0 ]; then
    say "Always-on agent instructions"
    note "Tell every agent session to boot devices through slimdev and name its device in every command."
    note "Claude Code: adds @SLIM-DEVICES.md to ~/.claude/CLAUDE.md. Cursor: a user rule. Codex: a block in ~/.codex/AGENTS.md."
    chosen=()
    for a in "${found[@]}"; do if ask "Install them for $a?" y; then chosen+=("$a"); fi; done
    if [ ${#chosen[@]} -gt 0 ]; then agents="$(IFS=,; echo "${chosen[*]}")"; fi
  fi
fi
if [ "$agents" != none ] && [ -n "$agents" ]; then
  ul_args=()
  [ "$dry" = 1 ] && ul_args+=(--dry-run)
  if [ "$agents" = all ]; then ul_args+=(--all)
  else IFS=, read -r -a list <<<"$agents"; for a in "${list[@]}"; do ul_args+=("--$a"); done; fi
  bash "$here/user-level/install.sh" "${ul_args[@]}"
fi

# ------------------------------------------------------------------------------- menu-bar app
if [ "$app" = ask ]; then
  say "Menu-bar app"
  note "Slimdev.app in /Applications: device count and memory in the menu bar, and the dashboard window."
  if ask "Install the menu-bar app?" y; then app=yes; else app=no; fi
fi
if [ "$app" = yes ]; then
  if [ -z "$app_src" ]; then
    if command -v swiftc >/dev/null; then
      app_src="$here/build/Slimdev.app"
      run rm -rf "$app_src"
      run mkdir -p "$app_src/Contents/MacOS"
      run cp "$here/mac/Info.plist" "$app_src/Contents/"
      run swiftc -O -swift-version 5 "$here/mac/main.swift" -o "$app_src/Contents/MacOS/Slimdev"
      run codesign --force -s - "$app_src"
    else
      note "swiftc not found: skipping the app (install Xcode); slimdev dash opens in the browser"
    fi
  fi
  if [ -n "$app_src" ]; then
    if [ "$dry" = 0 ]; then
      pkill -x Slimdev 2>/dev/null || true
      "$BIN" dash --stop >/dev/null 2>&1 || true   # the app starts it again, on the new binary
    fi
    run rm -rf "$APP_DIR/Slimdev.app"
    run cp -R "$app_src" "$APP_DIR/"
    [ "$dry" = 1 ] || xattr -dr com.apple.quarantine "$APP_DIR/Slimdev.app" 2>/dev/null || true
    run "$LSREGISTER" -f "$APP_DIR/Slimdev.app"   # registers slimdev://, which `slimdev dash` opens
    run open "$APP_DIR/Slimdev.app"
  fi
fi

# ---------------------------------------------------------------------------- PATH and check
case ":$PATH:" in
  *":$PREFIX/bin:"*) ;;
  *)
    rc="$HOME/.zshrc"; [ "${SHELL##*/}" = bash ] && rc="$HOME/.bash_profile"
    say "$PREFIX/bin is not on your PATH"
    if ask "Add it to $rc?" y; then
      # $PATH is meant to expand in the rc file, not here.
      # shellcheck disable=SC2016
      line=$(printf 'export PATH="%s/bin:$PATH"  # slimdev' "$PREFIX")
      if [ "$dry" = 1 ]; then note "would append to $rc: $line"
      else printf '\n%s\n' "$line" >> "$rc"; fi
    fi
    note "for this terminal: export PATH=\"$PREFIX/bin:\$PATH\"" ;;
esac

if [ "$dry" = 1 ]; then say "Dry run: nothing was changed"; exit 0; fi
say "Checking the install"
"$BIN" doctor || true
cat >&2 <<EOF

slimdev is installed. Restart your agent sessions (Claude Code, Cursor, Codex) so they load the
new instructions and hooks. Try it:

    ID=\$(slimdev android up)    # or: slimdev ios up
    slimdev ls
    slimdev down "\$ID"

Uninstall:  curl -fsSL https://raw.githubusercontent.com/$REPO/main/install.sh | bash -s -- --uninstall
EOF
