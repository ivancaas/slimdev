// Preloaded before every test file (bunfig.toml): no test may read or write the user's real
// ~/.cache/slimdev, where live sessions keep their claims.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "slimdev-test-"));
process.env.SLIMDEV_HOME = home;
process.env.SLIMDEV_NO_APP = "1";
// Nor the user's defaults file: tests see the built-in defaults.
process.env.SLIMDEV_DEFAULTS_FILE = join(home, "defaults");
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
