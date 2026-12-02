# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub's
[private vulnerability reporting](https://github.com/ivancaas/slimdev/security/advisories/new)
rather than in a public issue. Include the slimdev version (`slimdev --version`), what an attacker
needs (local user, a web page open in a browser, another process), and steps to reproduce.

You should get an answer within a week. Fixes are released as a new version and credited in
`CHANGELOG.md` unless you prefer otherwise.

## What slimdev exposes

slimdev runs on your Mac as your user. The parts worth knowing about:

- **Dashboard server** (`slimdev dash`): an HTTP and WebSocket server on `127.0.0.1` (port 7474,
  or a free one when that is taken) that shows device screens and forwards input to them. It is
  never bound to other interfaces. Every request, including the page itself, needs a per-launch
  token kept in `~/.cache/slimdev/dash.json` (mode 0600); the server also checks `Host` and
  `Origin`, so a web page in your browser cannot drive it.
- **Emulator gRPC bridge:** the Android emulator binds it on every interface and leaves it
  unauthenticated by default; slimdev starts emulators with `-grpc-use-token` and redacts the
  token from error messages.
- **Claude Code hook:** `slimdev hook pretooluse` reads each tool call to refuse commands aimed at a
  device another session holds. It is a guard against accidents between cooperating agents, not a
  sandbox: it does not stop a determined process from reaching a device. It only judges Bash calls
  and MCP tools whose names look device-related.
- **State** lives in `~/.cache/slimdev/` (mode 0700: claims, the dashboard token, serve-sim) and
  `~/.config/slimdev/` (your defaults file). Emulator logs go to `$TMPDIR/slimdev`.

## Supported versions

Only the latest release gets fixes.
