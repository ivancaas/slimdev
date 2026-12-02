#!/usr/bin/env bash
# Install slimdev's user-level agent instructions and the global slim-devices skill.
# Touches files outside this folder only for the agents you name. Backs up anything it replaces
# as <file>.pre-slimdev, once. Safe to re-run.
#
#   user-level/install.sh [--dry-run] [--uninstall] (--all | --claude --cursor --codex)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
skill_src="$here/../skill/SKILL.md"
skill_home="$HOME/.agents/skills/slim-devices"
begin='<!-- slimdev:begin -->'
end='<!-- slimdev:end -->'
dry=0 uninstall=0 claude=0 cursor=0 codex=0

usage() { sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
for a in "$@"; do
  case "$a" in
    --dry-run) dry=1 ;;
    --uninstall) uninstall=1 ;;
    --all) claude=1 cursor=1 codex=1 ;;
    --claude) claude=1 ;;
    --cursor) cursor=1 ;;
    --codex) codex=1 ;;
    *) usage ;;
  esac
done
[ $((claude + cursor + codex)) -gt 0 ] || usage

say() { if [ $dry = 1 ]; then echo "user-level (dry run): $*"; else echo "user-level: $*"; fi; }
do_() { if [ $dry = 1 ]; then say "would: $*"; else "$@"; fi; }

backup() {
  [ -e "$1" ] && [ ! -e "$1.pre-slimdev" ] && do_ cp -P "$1" "$1.pre-slimdev"
  return 0
}

install_file() {
  local src="$1" dest="$2"
  if [ -f "$dest" ] && cmp -s "$src" "$dest"; then say "$dest: current"; return; fi
  backup "$dest"
  do_ mkdir -p "$(dirname "$dest")"
  do_ cp "$src" "$dest"
  say "$dest: installed"
}

link_skill() {
  local dir="$1/skills/slim-devices"
  if [ -L "$dir" ] || [ -e "$dir" ]; then say "$dir: exists, left as is"; return; fi
  do_ mkdir -p "$1/skills"
  do_ ln -s "$skill_home" "$dir"
  say "$dir -> $skill_home"
}

unlink_skill() {
  local dir="$1/skills/slim-devices"
  if [ -L "$dir" ] && [ "$(readlink "$dir")" = "$skill_home" ]; then do_ rm "$dir"; say "$dir: removed"; fi
}

strip_block() {
  [ -f "$1" ] || return 0
  grep -qF "$begin" "$1" || return 0
  do_ sed -i '' "/$begin/,/$end/d" "$1"
  say "$1: slimdev block removed"
}

upsert_block() {
  local src="$1" dest="$2" tmp
  tmp="$(mktemp)"
  if [ -f "$dest" ]; then sed "/$begin/,/$end/d" "$dest" > "$tmp"; fi
  { printf '%s\n' "$begin"; cat "$src"; printf '%s\n' "$end"; } >> "$tmp"
  if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then say "$dest: current"; rm -f "$tmp"; return; fi
  backup "$dest"
  do_ mkdir -p "$(dirname "$dest")"
  do_ cp "$tmp" "$dest"
  rm -f "$tmp"
  say "$dest: slimdev block written"
}

need_dir() {
  [ -d "$1" ] && return 0
  say "skipping $2: $1 does not exist (is $2 installed?)"
  return 1
}

if [ $uninstall = 1 ]; then
  if [ $claude = 1 ]; then
    [ -f "$HOME/.claude/CLAUDE.md" ] && grep -qxF '@SLIM-DEVICES.md' "$HOME/.claude/CLAUDE.md" &&
      do_ sed -i '' '/^@SLIM-DEVICES\.md$/d' "$HOME/.claude/CLAUDE.md" && say "$HOME/.claude/CLAUDE.md: import removed"
    [ -f "$HOME/.claude/SLIM-DEVICES.md" ] && do_ rm "$HOME/.claude/SLIM-DEVICES.md" && say "$HOME/.claude/SLIM-DEVICES.md: removed"
    unlink_skill "$HOME/.claude"
  fi
  if [ $cursor = 1 ]; then
    [ -f "$HOME/.cursor/rules/slim-devices.mdc" ] && do_ rm "$HOME/.cursor/rules/slim-devices.mdc" && say "$HOME/.cursor/rules/slim-devices.mdc: removed"
    unlink_skill "$HOME/.cursor"
  fi
  [ $codex = 1 ] && strip_block "$HOME/.codex/AGENTS.md"
  say "the shared skill at $skill_home is kept; delete it once no agent links to it"
  exit 0
fi

install_file "$skill_src" "$skill_home/SKILL.md"

if [ $claude = 1 ] && need_dir "$HOME/.claude" "Claude Code"; then
  install_file "$here/SLIM-DEVICES.md" "$HOME/.claude/SLIM-DEVICES.md"
  md="$HOME/.claude/CLAUDE.md"
  if [ -f "$md" ] && grep -qxF '@SLIM-DEVICES.md' "$md"; then
    say "$md: already imports @SLIM-DEVICES.md"
  else
    backup "$md"
    if [ $dry = 1 ]; then say "would: add '@SLIM-DEVICES.md' to $md"
    else printf '@SLIM-DEVICES.md\n' >> "$md"; say "$md: '@SLIM-DEVICES.md' added"; fi
  fi
  link_skill "$HOME/.claude"
fi

if [ $cursor = 1 ] && need_dir "$HOME/.cursor" "Cursor"; then
  install_file "$here/slim-devices.mdc" "$HOME/.cursor/rules/slim-devices.mdc"
  link_skill "$HOME/.cursor"
fi

if [ $codex = 1 ] && need_dir "$HOME/.codex" "Codex"; then
  upsert_block "$here/codex-AGENTS.md" "$HOME/.codex/AGENTS.md"
fi

exit 0
