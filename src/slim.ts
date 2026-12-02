// Guest-side slimming of an Android emulator: settings (with their originals recorded so they
// can be restored), disabling apps an agent test never needs on the google_apis image, a crash-loop
// guard, memory trims, and the per-AVD record `slimdev android unslim` undoes from.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ADB, CACHE_DIR, log, nowIso, runAsync, sleep } from "./util";

export interface GuestSetting { ns: "global" | "secure" | "system"; key: string; value: string; nonAtd?: boolean }

/**
 * Animations off (UI tests wait less, Espresso wants it), a cap on cached background processes,
 * location, bluetooth and sync off, screen kept on while plugged in. On google_apis (non-ATD) also
 * mark setup as done, so nothing waits on the setup wizard.
 */
export const GUEST_SETTINGS: GuestSetting[] = [
  { ns: "global", key: "window_animation_scale", value: "0" },
  { ns: "global", key: "transition_animation_scale", value: "0" },
  { ns: "global", key: "animator_duration_scale", value: "0" },
  { ns: "global", key: "activity_manager_constants", value: "max_cached_processes=8" },
  { ns: "secure", key: "location_mode", value: "0" },
  { ns: "global", key: "bluetooth_on", value: "0" },
  { ns: "global", key: "auto_sync", value: "0" },
  { ns: "global", key: "stay_on_while_plugged_in", value: "7" },
  { ns: "secure", key: "user_setup_complete", value: "1", nonAtd: true },
  { ns: "global", key: "device_provisioned", value: "1", nonAtd: true },
];

const settingsFor = (nonAtd: boolean) => GUEST_SETTINGS.filter((s) => nonAtd || !s.nonAtd);
const quiet = (c: string) => `${c} >/dev/null 2>&1`;
/** As root where the image allows it (ATD and google_apis are userdebug: \`su\` exists; Play images have none). */
const DROP_CACHES = "su 0 sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches'";

/**
 * Before a snapshot save: drop the page cache, then fill free guest memory with zeros through a
 * tmpfs and free it again. Freed pages keep their old bytes, and the snapshot stores (and every boot
 * from it loads, into host memory) each non-zero page; zero pages are skipped on load. Root only.
 */
export const zeroFreeScript = () => "su 0 sh -c '" + [
  "sync", "echo 3 > /proc/sys/vm/drop_caches",
  "f=$(grep MemFree /proc/meminfo | tr -s \" \" | cut -d\" \" -f2)", "n=$((f / 1024 - 96))",
  "d=/data/local/tmp/slimdev-zero", "mkdir -p $d", "mount -t tmpfs -o size=$((n + 16))m slimdevzero $d",
  "dd if=/dev/zero of=$d/z bs=1048576 count=$n 2>/dev/null", "rm -f $d/z", "umount $d", "rmdir $d",
].join("; ") + "' >/dev/null 2>&1; true";

/** Free what the guest holds after boot: kill cached background apps, then drop the page cache. */
export const trimScript = () => ["am kill-all", DROP_CACHES].map(quiet).join("; ") + "; true";

/**
 * The guest settings as one `adb shell` script. Every line tolerates failure: a setting an image
 * lacks is skipped, not fatal.
 */
export function guestTweakScript(o: { nonAtd?: boolean; trim?: boolean } = {}): string {
  return [
    ...settingsFor(!!o.nonAtd).map((s) => `settings put ${s.ns} ${s.key} ${s.value}`),
    "cmd location set-location-enabled false",
    "cmd bluetooth_manager disable",
  ].map(quiet).join("; ") + (o.trim === false ? "; true" : "; " + trimScript());
}

/** Prints `ns/key=value` for every setting slimming changes (value "null" when unset). */
export const readSettingsScript = (nonAtd = true) =>
  settingsFor(nonAtd).map((s) => `echo "${s.ns}/${s.key}=$(settings get ${s.ns} ${s.key})"`).join("; ");

export function parseSettings(out: string): Record<string, string> {
  const r: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^((?:global|secure|system)\/\w+)=(.*)$/);
    if (m) r[m[1]] = m[2];
  }
  return r;
}

const shq = (s: string) => "'" + s.replace(/'/g, `'\\''`) + "'";

/** The script that puts recorded originals back (and turns location / bluetooth back on if they were). */
export function restoreScript(orig: Record<string, string>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(orig)) {
    const [ns, key] = k.split("/");
    lines.push(v === "null" || v === "" ? `settings delete ${ns} ${key}` : `settings put ${ns} ${key} ${shq(v)}`);
  }
  if (orig["secure/location_mode"] && orig["secure/location_mode"] !== "0" && orig["secure/location_mode"] !== "null") lines.push("cmd location set-location-enabled true");
  if (orig["global/bluetooth_on"] === "1") lines.push("cmd bluetooth_manager enable");
  return lines.map(quiet).join("; ") + "; true";
}

// ------------------------------------------------------------------ package disabling (google_apis)

/**
 * Apps on the google_apis image that no agent test needs, by what they are. Only the ones the
 * image actually has and that are enabled get disabled (`pm disable-user --user 0`), so the list
 * can name packages of other images and API levels. Left out on purpose: intent targets a test may
 * open (dialer, contacts, messaging, browser, camera, Play Store), see NEVER_DISABLE.
 */
export const DEBLOAT: Record<string, string[]> = {
  assistant: ["com.google.android.googlequicksearchbox", "com.google.android.as", "com.google.android.as.oss", "com.google.android.apps.bard"],
  media: ["com.google.android.apps.photos", "com.google.android.youtube", "com.google.android.videos", "com.google.android.music",
    "com.google.android.apps.youtube.music", "com.google.android.apps.maps", "com.google.android.gm", "com.google.android.apps.docs",
    "com.android.gallery3d", "com.android.music", "com.android.DeviceAsWebcam"],
  telephonyExtras: ["com.google.android.cellbroadcastservice", "com.android.cellbroadcastreceiver", "com.google.android.cellbroadcastreceiver",
    "com.google.android.telephony.satellite", "com.android.stk", "com.android.imsserviceentitlement", "com.android.carrierdefaultapp"],
  wellbeingAi: ["com.google.android.apps.wellbeing", "com.google.android.settings.intelligence", "com.google.android.apps.restore",
    "com.google.android.configupdater", "com.google.android.projection.gearhead", "com.google.android.ondevicepersonalization.services",
    "com.google.android.federatedcompute", "com.google.android.apps.safetyhub", "com.google.android.markup", "com.google.android.apps.pulse",
    "com.google.android.glasses.companion", "com.google.android.glasses.core"],
  accessibilitySpeech: ["com.google.android.tts", "com.google.android.marvin.talkback", "com.google.android.apps.accessibility.voiceaccess"],
  printing: ["com.android.printspooler", "com.android.bips", "com.google.android.printservice.recommendation"],
  extras: ["com.google.android.feedback", "com.android.traceur", "com.android.dreams.basic", "com.android.dreams.phototable",
    "com.android.wallpaper.livepicker", "com.google.android.apps.wallpaper", "com.android.emergency", "com.android.calendar",
    "com.google.android.calendar", "com.android.deskclock", "com.google.android.deskclock", "com.android.calculator2",
    "com.google.android.calculator", "com.android.bluetoothmidiservice", "com.android.emulator.multidisplay"],
};

/**
 * Never disabled, whatever a list says: boot (Android 16+ crash-loops system_server without the
 * bluetooth APK), Play services and WebView (what --webview exists for), setup and launcher, and
 * the apps tests open by intent.
 */
export const NEVER_DISABLE = new Set([
  "com.google.android.bluetooth", "com.android.bluetooth", "com.google.android.gms", "com.google.android.gsf",
  "com.google.android.gms.policy_sidecar_aps", "com.google.android.webview", "com.android.webview",
  "com.google.android.trichromelibrary", "com.android.chrome", "com.android.vending", "com.google.android.setupwizard",
  "com.android.setupwizard", "com.google.android.apps.nexuslauncher", "com.android.launcher3", "com.android.systemui",
  "com.android.settings", "com.android.phone", "com.android.server.telecom", "com.android.shell", "com.google.android.permissioncontroller",
  "com.google.android.packageinstaller", "com.google.android.documentsui", "com.google.android.inputmethod.latin",
  "com.google.android.networkstack", "com.google.android.ext.services", "com.google.android.dialer", "com.google.android.contacts",
  "com.google.android.apps.messaging", "com.android.camera2", "com.google.android.providers.media.module",
]);

/** What to disable on a guest whose enabled packages are `enabled`. Pure, for tests. */
export function debloatPlan(enabled: Iterable<string>): string[] {
  const have = new Set(enabled);
  return Object.values(DEBLOAT).flat().filter((p) => have.has(p) && !NEVER_DISABLE.has(p) && !p.startsWith("com.android.providers."));
}

export const parsePackages = (out: string) => out.split("\n").map((l) => l.trim().replace(/^package:/, "")).filter(Boolean);

/** Packages that `pm disable-user` reported as disabled. */
export const parseDisabled = (out: string) =>
  [...out.matchAll(/Package (\S+) new state: disabled-user/g)].map((m) => m[1]);

const shell = (serial: string, script: string, ms = 60_000) => runAsync([ADB, "-s", serial, "shell", script], ms);

/**
 * The guest still works: system_server keeps one pid across a few seconds and the package
 * manager answers. A disabled package the framework needs shows as a system_server restart loop.
 */
export async function guestHealthy(serial: string, spanMs = 4000): Promise<boolean> {
  const pid = async () => (await shell(serial, "pidof system_server", 10_000)).stdout.trim();
  const first = await pid();
  await sleep(spanMs);
  const [second, pm] = [await pid(), await shell(serial, "pm path android", 10_000)];
  return !!first && first === second && pm.code === 0 && pm.stdout.includes("package:");
}

/**
 * Disable the DEBLOAT apps the guest has, then check it still works. When it does not, every
 * package this call disabled is enabled again and an error says so. Returns what stays disabled.
 */
export async function debloat(serial: string): Promise<string[]> {
  const list = await shell(serial, "pm list packages -e", 30_000);
  if (list.code !== 0) { log(`${serial}: pm list packages failed, nothing disabled`); return []; }
  const plan = debloatPlan(parsePackages(list.stdout));
  if (!plan.length) return [];
  const r = await shell(serial, plan.map((p) => `pm disable-user --user 0 ${p} 2>/dev/null`).join("; ") + "; true", 120_000);
  const done = parseDisabled(r.stdout);
  if (await guestHealthy(serial)) return done;
  log(`${serial}: the guest stopped answering after disabling ${done.length} apps (crash loop): enabling them again`);
  await reenable(serial, done);
  if (!(await guestHealthy(serial))) log(`${serial}: still unhealthy after re-enabling; stop it (slimdev down ${serial}) and boot a fresh one`);
  else log(`${serial}: recovered; booting on without the disabled apps`);
  return [];
}

export async function reenable(serial: string, pkgs: string[]) {
  if (!pkgs.length) return;
  await shell(serial, pkgs.map((p) => quiet(`pm enable --user 0 ${p}`)).join("; ") + "; true", 120_000);
}

// ------------------------------------------------------------------ the per-AVD record

/** What slimdev changed on an AVD, so `android unslim` can put it back. */
export interface SlimRecord {
  avd: string;
  /** `ns/key` → the value before the first slim (`null` = unset). */
  settings: Record<string, string>;
  disabled: string[];
  at: string;
}

const SLIM_DIR = join(CACHE_DIR, "slim");
const recordFile = (avd: string) => join(SLIM_DIR, `${avd.replace(/[^\w.-]/g, "_")}.json`);

export function readRecord(avd: string): SlimRecord | undefined {
  try { return JSON.parse(readFileSync(recordFile(avd), "utf8")); } catch { return undefined; }
}

/** Merge into the record: the first original of a setting wins (a second slim reads slimmed values). */
export function mergeRecord(old: SlimRecord | undefined, avd: string, settings: Record<string, string>, disabled: string[]): SlimRecord {
  return {
    avd,
    settings: { ...settings, ...(old?.settings ?? {}) },
    disabled: [...new Set([...(old?.disabled ?? []), ...disabled])],
    at: nowIso(),
  };
}

export function writeRecord(r: SlimRecord) {
  mkdirSync(SLIM_DIR, { recursive: true });
  writeFileSync(recordFile(r.avd), JSON.stringify(r, null, 2) + "\n");
}

export const dropRecord = (avd: string) => rmSync(recordFile(avd), { force: true });

/**
 * Slim a booted guest: settings (originals read first when `record`), apps off on google_apis,
 * then a memory trim. `record` is for writable instances (a bake, `android slim`), whose
 * changes outlive the boot; a -read-only instance forgets them at shutdown.
 */
export async function slimGuest(serial: string, o: { avd: string; nonAtd: boolean; debloat: boolean; record: boolean }) {
  const orig = o.record ? parseSettings((await shell(serial, readSettingsScript(o.nonAtd), 30_000)).stdout) : {};
  const t = await shell(serial, guestTweakScript({ nonAtd: o.nonAtd, trim: false }), 60_000);
  if (t.code !== 0) log(`${serial}: guest settings failed (ignored): ${t.stderr.trim()}`);
  const disabled = o.debloat ? await debloat(serial) : [];
  if (disabled.length) log(`${serial}: disabled ${disabled.length} apps`);
  await shell(serial, trimScript(), 60_000);
  if (o.record && (Object.keys(orig).length || disabled.length)) writeRecord(mergeRecord(readRecord(o.avd), o.avd, orig, disabled));
  return disabled;
}

/** Put a guest back as the record says. */
export async function unslimGuest(serial: string, rec: SlimRecord) {
  await reenable(serial, rec.disabled);
  await shell(serial, restoreScript(rec.settings), 60_000);
}

/** Put config.ini back from the copy slimdev kept before its first change. */
export function restoreConfig(avdDir: string): boolean {
  const cfg = join(avdDir, "config.ini");
  if (!existsSync(`${cfg}.bak`)) return false;
  copyFileSync(`${cfg}.bak`, cfg);
  rmSync(`${cfg}.bak`);
  return true;
}
