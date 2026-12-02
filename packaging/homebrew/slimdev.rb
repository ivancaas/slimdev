# Homebrew formula for the ivancaas/homebrew-tap repository:
#   brew install ivancaas/tap/slimdev
# After each release, update url and sha256 (from slimdev-macos-arm64.tar.gz.sha256).
class Slimdev < Formula
  desc "Low-memory iOS simulators and Android emulators, claimed per AI-agent session"
  homepage "https://github.com/ivancaas/slimdev"
  url "https://github.com/ivancaas/slimdev/releases/download/v2.0.0/slimdev-macos-arm64.tar.gz"
  sha256 "REPLACE_WITH_RELEASE_SHA256"
  license "MIT"

  depends_on arch: :arm64
  depends_on :macos

  def install
    bin.install "bin/slimdev"
    pkgshare.install "skill", "user-level", "install.sh", "Slimdev.app"
  end

  def caveats
    <<~EOS
      slimdev is installed. To wire it into your agents (Claude Code hooks, always-on
      instructions for Claude Code / Cursor / Codex) and add the menu-bar app, run:

        bash #{opt_pkgshare}/install.sh --configure --prefix #{HOMEBREW_PREFIX}

      It asks before changing anything outside Homebrew. iOS simulators also need simslim:

        brew install mobai-app/tap/simslim
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/slimdev --version")
  end
end
