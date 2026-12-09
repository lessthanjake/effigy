#!/usr/bin/env node
/**
 * effigy — a headed browser that remembers who you are.
 *
 * ## Why this exists
 *
 * The Playwright MCP `--extension` bridge drives your real Chrome through a
 * websocket relay whose port is reassigned every time the MCP server restarts.
 * The extension keeps pointing at the dead port, so mid-automation every call
 * dies with "Target page, context or browser has been closed" and only a manual
 * Chrome-side re-handshake (extension icon -> Connect) revives it. Fine for one
 * action; unusable across a multi-step flow.
 *
 * effigy removes the relay from the picture. It launches its *own* headed
 * Chromium against a dedicated, persistent user-data-dir, and exposes it on a
 * fixed CDP port. Log that profile into a site once — Phala, a testnet faucet,
 * Rabby — and every later run inherits the session. Nothing to re-handshake,
 * no port to go stale, no fight with the daily-driver Chrome profile (which is
 * locked by the running Chrome and must never be used here).
 *
 * The daemon holds the body; each command is a short-lived CDP client that
 * steps in, acts, and steps out. Between commands the window just sits there,
 * logged in, visible to you.
 *
 * ## The one thing it will not do
 *
 * effigy never touches wallet UI. It refuses to click or type into any
 * `chrome-extension://` page. The agent drives the dapp and may initiate a
 * transaction; the Rabby popup is yours to sign or reject. That rule is
 * enforced in code (see `assertNotWalletUI`), not just in a comment.
 *
 * ## Usage
 *
 *   effigy up [--profile NAME] [--port N] [--channel chrome] [--no-rabby]
 *   effigy setup                       one-time: opens Rabby + prints checklist
 *   effigy status | tabs | down
 *   effigy leases [--prune]            who holds which tab; --prune drops dead ones
 *   effigy check <url> [--expect-selector SEL] [--reject-text T]   exit 2 if signed out
 *   effigy goto <url> [--new] [--wait-for SEL] [--tab N]
 *   effigy shot <out.png> [--full] [--tab N]
 *   effigy text [--selector SEL] [--tab N]
 *   effigy click <"TEXT"|--selector SEL> [--accept-dialogs [--dialog-text T]] [--tab N]
 *   effigy type --selector SEL <text> [--enter] [--tab N]
 *   effigy press <Key> [--tab N]
 *   effigy eval <js> [--tab N]
 *   effigy wait <ms|selector> [--tab N]
 *   effigy console [--n 40] [--clear]
 *   effigy net [--n 40] [--clear]
 *   effigy close [--tab N]
 *   effigy run <script.mjs>            default export: async ({ context, page }) => {}
 *
 * Profiles live in ~/.effigy/profiles/<name> and are never committed anywhere.
 */
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CLONE_DISABLE_SWITCH,
  HAND_DISABLE_SWITCH,
  PLAYWRIGHT_DISABLE_SWITCH,
  carryVerdict,
  daysSince,
} from "./lib/clone-key.mjs";
import { LEASE_TTL_MS, classifyLeases, idleLabel } from "./lib/leases.mjs";

// Optional Native Messaging transport. The existing launcher/profile path stays untouched.
if (process.argv[2] === "assist") {
  try { await (await import("./lib/assist-cli.mjs")).main(process.argv.slice(3)); }
  catch (error) { console.error(`effigy assist: ${error.message}`); process.exit(1); }
  process.exit(0);
}

const HOME = os.homedir();
const ROOT = path.join(HOME, ".effigy");
const DEFAULT_PORT = 9333;
const RABBY_ID = "acmacodkjbdgmoleebolmdjonilkdbch";

// ---------------------------------------------------------------- arg parsing

const argv = process.argv.slice(2);
const command = argv[0];
const flag = (name, dflt = undefined) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const has = (name) => argv.includes(`--${name}`);
/** Positional args, minus the command and any `--flag value` pairs. */
const positional = () => {
  const out = [];
  for (let i = 1; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      if (argv[i + 1] && !argv[i + 1].startsWith("--") && VALUED_FLAGS.has(argv[i].slice(2))) i++;
      continue;
    }
    out.push(argv[i]);
  }
  return out;
};
const VALUED_FLAGS = new Set(["profile", "port", "channel", "tab", "selector", "wait-for", "n", "timeout", "as", "window-size", "browser", "from", "to", "dialog-text", "host", "expect-selector", "reject-text"]);

/**
 * Who is asking. You may run many agent sessions at once, and any of them may
 * want a browser — that concurrency is the whole reason the MCP extension bridge
 * failed (one extension, N relays, last-connect wins). effigy resolves it at the
 * tab level instead: every session leases its own tab in the shared window, so
 * two agents can drive the same logged-in profile without stealing each other's
 * page. `CLAUDE_CODE_SESSION_ID` is present in every command's environment, so
 * this needs no flag and no discipline from you.
 */
const SESSION =
  flag("as") ||
  process.env.EFFIGY_LEASE ||
  (process.env.CLAUDE_CODE_SESSION_ID ? "s" + process.env.CLAUDE_CODE_SESSION_ID.replace(/-/g, "").slice(0, 8) : null) ||
  `pid${process.ppid}`;

/**
 * Profile resolution, most specific first:
 *   --profile NAME     explicit wins, always
 *   --ephemeral        a throwaway identity for this session, deleted on `down`
 *   EFFIGY_PROFILE     the shell's standing choice
 *   eph-<session> up   this session already booted an ephemeral window — stay in
 *                      it, so `--ephemeral` is a thing you say once, not on
 *                      every command
 *   default
 */
const PROFILE = (() => {
  const explicit = flag("profile");
  if (explicit) return explicit;
  if (has("ephemeral")) return `eph-${SESSION}`;
  if (process.env.EFFIGY_PROFILE) return process.env.EFFIGY_PROFILE;
  if (fs.existsSync(path.join(ROOT, "state", `eph-${SESSION}.json`))) return `eph-${SESSION}`;
  return "default";
})();
const paths = {
  profile: path.join(ROOT, "profiles", PROFILE),
  state: path.join(ROOT, "state", `${PROFILE}.json`),
  leases: path.join(ROOT, "state", `${PROFILE}.leases`),
  hand: path.join(ROOT, "state", `${PROFILE}.hand.json`),
  logs: path.join(ROOT, "logs", PROFILE),
  extensions: path.join(ROOT, "extensions"),
};
const logFile = (name) => path.join(paths.logs, name);

const die = (msg, code = 1) => {
  console.error(msg);
  process.exit(code);
};

// ------------------------------------------------------------- state helpers

const readState = () => {
  try {
    return JSON.parse(fs.readFileSync(paths.state, "utf8"));
  } catch {
    return null;
  }
};
const writeState = (s) => {
  fs.mkdirSync(path.dirname(paths.state), { recursive: true });
  fs.writeFileSync(paths.state, JSON.stringify(s, null, 2));
};
const clearState = () => fs.rmSync(paths.state, { force: true });

/** The plain-browser record left by `effigy hand`, or null once that browser has exited. */
const readHand = () => {
  let h;
  try {
    h = JSON.parse(fs.readFileSync(paths.hand, "utf8"));
  } catch {
    return null;
  }
  let alive = false;
  try {
    process.kill(h.pid, 0);
    alive = true;
  } catch (err) {
    alive = err.code === "EPERM";
  }
  if (alive) return h;
  fs.rmSync(paths.hand, { force: true });
  return null;
};

const cdpAlive = async (port, ms = 800) => {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(ms),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
};

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

/**
 * Probe a recorded daemon. A busy Chrome can miss the 800ms probe; treating
 * that as death used to delete the state file while the daemon kept running,
 * orphaning a window no command could see or take down. So: retry with a
 * longer timeout, and only call it dead when the daemon process is gone too.
 *   { info }        live
 *   { dead: true }  process gone; safe to clear state
 *   { hung: true }  process alive, CDP silent; leave state alone
 */
const probe = async (state) => {
  const info = (await cdpAlive(state.port)) ?? (await cdpAlive(state.port, 5000));
  if (info) return { info };
  return pidAlive(state.pid) ? { hung: true } : { dead: true };
};

const hungMessage = (state) =>
  `effigy: daemon for "${PROFILE}" (pid ${state.pid}) is alive but CDP on port ${state.port} is not answering.\n` +
  `        Retry in a moment; if it stays stuck, \`effigy down --profile ${PROFILE}\`.`;

/** Resolve a live daemon, or exit with instructions. */
const requireLive = async () => {
  const state = readState();
  if (!state) die(`effigy: no daemon for profile "${PROFILE}". Start one: effigy up${await alsoUp("\n        ")}`);
  const { info, hung } = await probe(state);
  if (hung) die(hungMessage(state));
  if (!info) {
    clearState();
    die(
      `effigy: daemon for "${PROFILE}" is gone (pid ${state.pid} exited — window closed?).\n` +
        `        Start a new one: effigy up --profile ${PROFILE}`,
    );
  }
  return { state, info };
};

/**
 * Profiles other than this one with a window up right now. A bare `effigy status`
 * answers for "default"; when that is down while "real" is up, "down" is true and
 * reads as "effigy is down". Every such answer names what is up instead.
 */
const otherLiveProfiles = async () => {
  let files = [];
  try {
    files = fs.readdirSync(path.join(ROOT, "state")).filter((f) => f.endsWith(".json") && !f.endsWith(".hand.json"));
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    const name = f.replace(/\.json$/, "");
    if (name === PROFILE) continue;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(ROOT, "state", f), "utf8"));
      if (!s?.port || !(await cdpAlive(s.port, 400))) continue;
      let leases = 0;
      try {
        leases = fs.readdirSync(path.join(ROOT, "state", `${name}.leases`)).filter((x) => x.endsWith(".json")).length;
      } catch {
        /* no leases dir yet */
      }
      out.push({ name, port: s.port, leases });
    } catch {
      /* unreadable state is not a live window */
    }
  }
  return out;
};
const alsoUp = async (lead = "\n") => {
  const others = await otherLiveProfiles();
  if (!others.length) return "";
  return (
    lead +
    `also up: ${others.map((o) => `${o.name} (port ${o.port}, ${o.leases} lease${o.leases === 1 ? "" : "s"})`).join(", ")}` +
    `. Add --profile ${others[0].name}`
  );
};

// ------------------------------------------------------------------ up: boot

/**
 * Rabby ships to the real Chrome profile as a versioned unpacked directory. We
 * copy the newest one into ~/.effigy/extensions so the automation profile gets
 * the *code* without ever reading from (or locking) the live Chrome profile.
 *
 * The copy carries no keys — a freshly loaded Rabby is an empty wallet. You
 * import a wallet into it once, by hand, in the headed window. Use a wallet
 * you would be comfortable losing: this profile sits unencrypted on disk and
 * an agent drives the pages next to it.
 */
const stageRabby = async () => {
  const roots = ["Default", "Profile 1", "Profile 2", "Profile 3"]
    .map((p) => path.join(HOME, "Library/Application Support/Google/Chrome", p, "Extensions", RABBY_ID))
    .filter((p) => fs.existsSync(p));
  if (!roots.length) return null;
  let best = null;
  for (const root of roots) {
    for (const v of await fsp.readdir(root)) {
      if (!fs.existsSync(path.join(root, v, "manifest.json"))) continue;
      const key = v.split("_")[0].split(".").map(Number);
      if (!best || cmpVersion(key, best.key) > 0) best = { key, dir: path.join(root, v), v };
    }
  }
  if (!best) return null;
  const dest = path.join(paths.extensions, `rabby-${best.v}`);
  if (!fs.existsSync(path.join(dest, "manifest.json"))) {
    await fsp.rm(dest, { recursive: true, force: true });
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.cp(best.dir, dest, { recursive: true });
    // `_metadata` is the web-store signature; it is meaningless unpacked and
    // Chromium warns about it, so drop it.
    await fsp.rm(path.join(dest, "_metadata"), { recursive: true, force: true });
  }
  return dest;
};
const cmpVersion = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

// ------------------------------------------------------------------- cloning

const CHROME_ROOT = path.join(HOME, "Library/Application Support/Google/Chrome");

/**
 * Chromium-family browsers a profile can be cloned from. Each keeps its cookie key
 * in the login Keychain under its own "<Name> Safe Storage" item, and only that
 * browser's binary is on the item's ACL — so a clone must be launched with the
 * SAME binary it came from (Chrome via Playwright's `channel`, others via
 * `executablePath`). `up` reads `browser` from the clone marker and does this.
 */
const BROWSERS = {
  chrome: { root: CHROME_ROOT, exe: null, label: "Chrome" },
  brave: {
    root: path.join(HOME, "Library/Application Support/BraveSoftware/Brave-Browser"),
    exe: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    label: "Brave",
  },
  edge: {
    root: path.join(HOME, "Library/Application Support/Microsoft Edge"),
    exe: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    label: "Edge",
  },
};
const readCloneMarker = (profileDir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(profileDir, ".effigy-clone.json"), "utf8"));
  } catch {
    return null;
  }
};

const writeCloneMarker = (profileDir, marker) =>
  fs.writeFileSync(path.join(profileDir, ".effigy-clone.json"), JSON.stringify(marker, null, 2));

/**
 * A clone is a snapshot; a window left up for a week is still showing last week's
 * sessions. Past this age `up` and `status` say so.
 */
const CLONE_STALE_DAYS = Number(process.env.EFFIGY_CLONE_STALE_DAYS || 7);
const cloneAgeNote = (marker) => {
  const days = daysSince(marker?.at);
  if (days === null || days < CLONE_STALE_DAYS) return "";
  return `clone is ${days}d old; sessions in it may have aged out. Re-take: effigy down && effigy clone --force --to ${PROFILE}`;
};

/** What `up` and `status` say when the first boot of a clone lost its cookies. */
const carryWarning = (marker) => {
  const c = marker?.carried;
  if (!c || c.ok !== false) return "";
  return (
    `warning: this clone lost its sessions on first boot: ${c.live} of ${c.expected} cookies survived.\n` +
    `         The browser could not decrypt the copied cookies (a browser update changed how they are\n` +
    `         keyed; see "Cookies that do not survive a clone" in the README). Sign in inside this\n` +
    `         profile instead: effigy hand <url> --profile ${PROFILE}`
  );
};

/**
 * Cookie rows in a Chrome cookie DB, and how many of those should still be there
 * after a restart (persistent and unexpired). Counts only; values are never read.
 */
const cookieRowCounts = async (db) => {
  const { execFileSync } = await import("node:child_process");
  // Chrome stores times as microseconds since 1601-01-01.
  const nowChrome = (Date.now() + 11_644_473_600_000) * 1000;
  try {
    const out = execFileSync(
      "/usr/bin/sqlite3",
      [`file:${db}?mode=ro`, `select count(*), coalesce(sum(is_persistent = 1 and expires_utc > ${nowChrome}), 0) from cookies`],
      { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] },
    );
    const [rows, expected] = out.trim().split("|").map(Number);
    return Number.isFinite(rows) ? { rows, expected } : null;
  } catch {
    return null;
  }
};

/**
 * What NOT to carry over from a real Chrome profile.
 *
 * Two kinds of exclusion, and the distinction matters:
 *
 *   caches — pure bulk. A profile is mostly cache; none of it is session state,
 *   and copying it turns a 200MB clone into a 5GB one.
 *
 *   credentials we don't need — "Login Data" is the saved-password store and
 *   "Web Data" holds autofill including card numbers. Cloning a *logged-in*
 *   browser needs neither: the cookies already carry the sessions. Copying them
 *   would put your password vault in a second place on disk to buy nothing,
 *   so the clone deliberately leaves them behind.
 */
const CLONE_SKIP = [
  "Cache", "Code Cache", "GPUCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache",
  "Media Cache", "Application Cache", "Service Worker/CacheStorage", "Service Worker/ScriptCache",
  "component_crx_cache", "optimization_guide", "Safe Browsing", "Segmentation Platform",
  "blob_storage", "Crashpad", "ShaderCache", "GrShaderCache", "Download Service",
  "Login Data", "Login Data For Account", "Web Data", "AutofillStrikeDatabase",
  "History", "Favicons", "Top Sites", "Visited Links", "Network Action Predictor",
  // Bulk with no bearing on being logged in. "Sessions" is also actively unwanted:
  // it would restore your real open tabs into the automation window.
  "shared_proto_db", "Sessions", "Conversions", "Site Characteristics Database",
];
const skipEntry = (rel) => CLONE_SKIP.some((s) => rel === s || rel.startsWith(`${s}/`) || rel.startsWith(`${s}-`));

const dirSize = (dir) => {
  let total = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) total += fs.statSync(p).size;
    }
  };
  try {
    walk(dir);
  } catch {
    /* best effort */
  }
  return total;
};
const mb = (bytes) => `${(bytes / 1e6).toFixed(0)}MB`;

/**
 * Copy a live SQLite file consistently. Chrome is running while we clone, so a
 * plain `cp` of Cookies can catch a half-written page; `.backup` takes a proper
 * snapshot through SQLite's own locking.
 */
const copySqlite = async (src, dst) => {
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync("/usr/bin/sqlite3", [src, `.backup '${dst}'`], { stdio: "ignore", timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
};
const SQLITE_FILES = new Set(["Cookies", "Network/Cookies", "Affiliation Database", "Trust Tokens"]);

/** Warn (don't kill) when the other headed stack is up — they fight over CDP. */
const collisionWarning = async () => {
  const { execSync } = await import("node:child_process");
  try {
    const ps = execSync("ps -Ao command= 2>/dev/null || true", { encoding: "utf8" });
    if (ps.includes("gstack/browse/src/server.ts")) {
      console.error(
        "warning: the gstack /browse daemon is running. It lingers and fights other\n" +
          "         CDP clients. Tear it down first:  pkill -f 'gstack/browse/src/server.ts'",
      );
    }
  } catch {
    /* ps is best-effort */
  }
};

/** First port at or above `start` that nothing is listening on. */
const freePort = async (start) => {
  const net = await import("node:net");
  for (let p = start; p < start + 100; p++) {
    const open = await new Promise((resolve) => {
      const s = net.createServer();
      s.once("error", () => resolve(false));
      s.once("listening", () => s.close(() => resolve(true)));
      s.listen(p, "127.0.0.1");
    });
    if (open) return p;
  }
  die(`effigy: no free port in ${start}..${start + 100}`);
};

const up = async () => {
  const hand = readHand();
  if (hand)
    die(
      `effigy: profile "${PROFILE}" is open as a plain browser (pid ${hand.pid}) from \`effigy hand\`.\n` +
        `        Quit that window first; Chrome locks the profile to one process.`,
    );
  const existing = readState();
  if (existing) {
    const { info, hung } = await probe(existing);
    if (info) {
      console.log(`already up: profile=${PROFILE} port=${existing.port} pid=${existing.pid}`);
      cloneNotes();
      return;
    }
    // A second Chrome on a locked user-data-dir would crash; report instead.
    if (hung) die(hungMessage(existing));
    clearState();
  }

  // Two sessions can call `up` on the same profile in the same second. Chrome
  // locks a user-data-dir to one process, so the loser would crash on launch —
  // instead it waits for the winner's window and joins it.
  fs.mkdirSync(path.dirname(paths.state), { recursive: true });
  const lock = `${paths.state}.lock`;
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch {
    for (let i = 0; i < 200; i++) {
      const s = readState();
      if (s?.port && (await cdpAlive(s.port))) {
        console.log(`already up: profile=${PROFILE} port=${s.port} pid=${s.pid} (booted by another session)`);
        cloneNotes();
        return;
      }
      await sleep(250);
    }
    fs.rmSync(lock, { force: true }); // the other side died mid-boot; take over
    return up();
  }
  const releaseLock = () => fs.rmSync(lock, { force: true });
  process.on("exit", releaseLock);

  // Ports are allocated, not assigned: N profiles across N sessions must never
  // have to coordinate on a number.
  const port = flag("port")
    ? Number(flag("port"))
    : await freePort(Number(process.env.EFFIGY_PORT || DEFAULT_PORT));
  await collisionWarning();

  fs.mkdirSync(paths.logs, { recursive: true });
  const out = fs.openSync(logFile("daemon.log"), "a");
  const child = spawn(
    process.execPath,
    [import.meta.filename, "__daemon", "--profile", PROFILE, "--port", String(port), ...passthrough()],
    { detached: true, stdio: ["ignore", out, out] },
  );
  child.unref();
  // Detached, but we still hold the handle for as long as this process lives —
  // so a daemon that dies on launch (profile lock, bad --channel) reports the
  // real reason instead of making the caller wait out the timeout.
  let died = null;
  child.on("exit", (code) => (died = code));

  // The daemon writes state only once the browser is actually serving CDP.
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (died !== null) {
      const log = fs.existsSync(logFile("daemon.log"))
        ? fs.readFileSync(logFile("daemon.log"), "utf8").trim().split("\n").slice(-8).join("\n")
        : "(no log)";
      die(`effigy: daemon exited immediately (code ${died}).\n${log}`);
    }
    const s = readState();
    if (s?.port && (await cdpAlive(s.port))) {
      console.log(`up: profile=${PROFILE} port=${s.port} pid=${s.pid} profileDir=${paths.profile}`);
      if (s.cloned) console.log(`cloned profile: real ${BROWSERS[readCloneMarker(paths.profile)?.browser || "chrome"]?.label ?? "Chrome"} binary, your own extensions and sessions`);
      else if (s.rabby) console.log(`rabby: loaded from ${s.rabby}`);
      else console.log("rabby: not loaded (no Rabby found in Chrome, or --no-rabby)");
      cloneNotes();
      return;
    }
    await sleep(250);
  }
  die(`effigy: daemon did not come up in 45s. Log: ${logFile("daemon.log")}`);
};
/** After `up`: what the caller should know about the clone behind this window. */
const cloneNotes = () => {
  const marker = readCloneMarker(paths.profile);
  if (!marker) return;
  const c = marker.carried;
  if (c?.judged && c.ok) console.log(`sessions: kept. ${c.live} cookies live after the first boot (${c.expected} unexpired were copied)`);
  for (const note of [carryWarning(marker), cloneAgeNote(marker)]) if (note) console.log(note);
};

/** Flags that must survive the re-spawn into the daemon process. */
const passthrough = () =>
  ["channel", "window-size"].flatMap((f) => (flag(f) ? [`--${f}`, flag(f)] : [])).concat(has("no-rabby") ? ["--no-rabby"] : []);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// -------------------------------------------------------------- the daemon

const daemon = async () => {
  const port = Number(flag("port", DEFAULT_PORT));
  fs.mkdirSync(paths.logs, { recursive: true });
  fs.mkdirSync(paths.profile, { recursive: true });

  // A cloned profile already carries your real extensions (Rabby included,
  // with his vault), and its cookies only decrypt under the real Chrome binary
  // — see `clone`. So: real Chrome, and no unpacked Rabby to bolt on.
  const marker = readCloneMarker(paths.profile);
  const cloned = !!marker;
  const browser = BROWSERS[marker?.browser || "chrome"] || BROWSERS.chrome;
  const rabby = has("no-rabby") || cloned ? null : await stageRabby().catch(() => null);
  const [w, h] = (flag("window-size", "1440,960") || "1440,960").split(",");

  const args = [
    `--remote-debugging-port=${port}`,
    `--window-size=${w},${h}`,
    "--no-first-run",
    "--no-default-browser-check",
  ];
  // Loading Rabby *without* --disable-extensions-except so that anything you
  // install from the Web Store into this profile keeps working too.
  if (rabby) args.push(`--load-extension=${rabby}`);
  // A clone's cookies only decrypt outside their original user-data-dir with this
  // protection off; see lib/clone-key.mjs. Replaces Playwright's own switch, which
  // is stripped below, because Chrome honours only the last --disable-features.
  if (cloned) args.push(CLONE_DISABLE_SWITCH);

  const context = await chromium.launchPersistentContext(paths.profile, {
    headless: false,
    // A clone launches with the binary it was cloned from (see BROWSERS): Chrome via
    // channel, Brave/Edge via executablePath (Playwright allows only one of the two).
    ...(cloned && browser.exe
      ? { executablePath: browser.exe }
      : { channel: flag("channel") || (cloned ? "chrome" : undefined) }),
    args,
    // Playwright adds --no-sandbox unless this is exactly true, on every
    // platform and even with channel "chrome". This window carries a signed-in
    // identity and a wallet and is pointed at the open web: a renderer exploit
    // without the sandbox runs as you, with your home directory in reach.
    chromiumSandbox: true,
    viewport: null, // let the real window size govern
    ignoreDefaultArgs: [
      // Drops the "controlled by automated software" tell that some login
      // flows score against you.
      "--enable-automation",
      // Playwright hands Chromium `--disable-extensions` by default, which
      // silently beats `--load-extension`: the browser comes up looking fine
      // and Rabby simply is not there (chrome-extension:// URLs return
      // ERR_BLOCKED_BY_CLIENT). Both of these have to go for a wallet to load.
      "--disable-extensions",
      "--disable-component-extensions-with-background-pages",
      // Playwright also passes `--use-mock-keychain`, which is right for a throwaway
      // profile and catastrophic for a cloned one: macOS cookie values are encrypted
      // with a key in the login Keychain, the mock keychain returns the wrong key,
      // and Chrome's response to cookies it cannot decrypt is to DELETE them. A clone
      // launched with it comes up looking fine and silently loses every session on
      // first run — 3701 cookies down to 8, which is how this was found.
      ...(cloned ? ["--use-mock-keychain", PLAYWRIGHT_DISABLE_SWITCH] : []),
    ],
  });

  // A new browser means new target ids: every lease from the last window points
  // at a tab that no longer exists.
  fs.rmSync(paths.leases, { recursive: true, force: true });

  // First boot of a clone: count what survived, once, and keep the answer in the
  // marker. A browser that discards the copied cookies otherwise looks healthy.
  if (cloned && marker.cookies && !marker.carried) {
    try {
      const live = (await context.cookies()).length;
      const verdict = carryVerdict({ expected: marker.cookies.expected, live });
      writeCloneMarker(paths.profile, { ...marker, carried: { ...verdict, live, at: new Date().toISOString() } });
      console.log(`[daemon] clone carry check: ${live} live of ${marker.cookies.expected} expected${verdict.ok ? "" : " (LOST)"}`);
    } catch (e) {
      console.log(`[daemon] clone carry check skipped: ${e.message}`);
    }
  }

  wireLogging(context);
  if (cloned) repairExtensionWorkers(context).catch((e) => console.log(`[daemon] worker repair skipped: ${e.message}`));

  writeState({
    profile: PROFILE,
    port,
    pid: process.pid,
    profileDir: paths.profile,
    rabby,
    cloned,
    startedAt: new Date().toISOString(),
  });
  console.log(`[daemon] up on ${port} (pid ${process.pid})`);

  // A page's beforeunload dialog (X's "leave page?" on a composer with text)
  // can be answered by a connected client and by this daemon at once; the
  // loser's Page.handleJavaScriptDialog rejects with "No dialog is showing"
  // as an unhandled rejection, which killed the daemon and closed the window
  // every time (2026-09-20). Log it and keep the window.
  process.on("unhandledRejection", (err) => {
    console.error("[daemon] unhandled rejection (kept alive):", err?.message ?? err);
  });

  // When you close the window, the context closes — tear the state down so
  // the next command says "start one" instead of timing out on a dead port.
  const bye = async () => {
    clearState();
    process.exit(0);
  };
  context.on("close", bye);
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
};

/**
 * Re-register extension service workers a clone lost.
 *
 * `clone` copies a running Chrome. Preferences (which records "worker registered
 * for version X") and the Service Worker database (which holds the registration)
 * can land out of step. Chrome trusts the preference, never re-registers, and the
 * extension is dead: its content script still injects a wallet into every page,
 * but nothing answers. MetaMask then hangs any dapp that asks it, and the
 * content scripts retry the dead port on every tab ("Receiving end does not
 * exist"), which is what once grew console.jsonl to 58GB.
 *
 * Reloading an extension from chrome://extensions registers its worker again and
 * touches nothing in its storage (a wallet's vault stays as it was). Only enabled
 * MV3 extensions whose manifest declares a background service_worker and that
 * have no live registration are reloaded.
 */
const repairExtensionWorkers = async (context) => {
  const page = await context.newPage();
  try {
    await page.goto("chrome://extensions/");
    const items = await page.evaluate(() => chrome.developerPrivate.getExtensionsInfo({ includeDisabled: false }));
    const cdp = await context.newCDPSession(page);
    const scopes = new Set();
    cdp.on("ServiceWorker.workerRegistrationUpdated", (e) =>
      e.registrations.forEach((r) => (r.isDeleted ? scopes.delete(r.scopeURL) : scopes.add(r.scopeURL))),
    );
    await cdp.send("ServiceWorker.enable");
    await new Promise((r) => setTimeout(r, 1500));
    const extRoot = path.join(paths.profile, "Default", "Extensions");
    // Any installed version's manifest will do: the page reports the display version
    // (MetaMask "13.48.0") while the folder carries the full one ("13.48.0.0_0").
    const declaresWorker = (id) => {
      try {
        return fs.readdirSync(path.join(extRoot, id)).some((d) => {
          try {
            return !!JSON.parse(fs.readFileSync(path.join(extRoot, id, d, "manifest.json"), "utf8")).background?.service_worker;
          } catch {
            return false;
          }
        });
      } catch {
        return false; // unpacked, or not where a Web Store install lives: leave it alone
      }
    };
    const dead = items.filter(
      (x) => x.state === "ENABLED" && !scopes.has(`chrome-extension://${x.id}/`) && declaresWorker(x.id),
    );
    for (const x of dead) await page.evaluate((id) => chrome.developerPrivate.reload(id, { failQuietly: true }), x.id);
    if (dead.length) console.log(`[daemon] re-registered extension workers: ${dead.map((x) => x.name).join(", ")}`);
    await cdp.detach();
  } finally {
    await page.close().catch(() => {});
  }
};

/**
 * Console + network capture. Agents cannot watch a window, so the daemon keeps
 * a rolling JSONL of everything the pages said while nobody was connected.
 *
 * Bounded two ways, because one broken extension retrying a dead port on every
 * tab once wrote 58GB here:
 *   - a line identical (file, level, text, page origin) to one written in the last
 *     minute is counted, not written; the next copy that does land carries
 *     `suppressed: N`.
 *   - each file rolls over to `<name>.1` at LOG_MAX bytes; one old generation is kept.
 */
const LOG_MAX = 20e6;
const LOG_QUIET_MS = 60_000;
const wireLogging = (context) => {
  const seen = new Map(); // key -> { at, suppressed }
  const sizes = new Map(); // file -> bytes, so rotation never stats per line
  const origin = (u) => {
    try {
      return new URL(u).origin;
    } catch {
      return u;
    }
  };
  const append = (file, row) => {
    try {
      const now = Date.now();
      const key = `${file}\0${row.level ?? row.kind}\0${row.status ?? ""}\0${row.text ?? row.error ?? ""}\0${origin(row.url)}`;
      const last = seen.get(key);
      if (last && now - last.at < LOG_QUIET_MS) {
        last.suppressed++;
        return;
      }
      if (seen.size > 5000) seen.clear();
      seen.set(key, { at: now, suppressed: 0 });
      const out = JSON.stringify({ t: new Date(now).toISOString(), ...row, ...(last?.suppressed ? { suppressed: last.suppressed } : {}) }) + "\n";
      const p = logFile(file);
      let size = sizes.get(p);
      if (size === undefined) size = fs.existsSync(p) ? fs.statSync(p).size : 0;
      if (size > LOG_MAX) {
        try {
          fs.renameSync(p, `${p}.1`);
        } catch {
          /* `console --clear` already removed it; the count was stale */
        }
        size = 0;
      }
      fs.appendFileSync(p, out);
      sizes.set(p, size + Buffer.byteLength(out));
    } catch {
      /* logging must never take the daemon down */
    }
  };
  const attach = (page) => {
    const where = () => page.url();
    page.on("console", (m) => {
      if (m.type() === "error" || m.type() === "warning")
        append("console.jsonl", { level: m.type(), text: m.text(), url: where() });
    });
    page.on("pageerror", (e) => append("console.jsonl", { level: "pageerror", text: String(e), url: where() }));
    page.on("requestfailed", (r) =>
      append("net.jsonl", { kind: "failed", url: r.url(), error: r.failure()?.errorText }),
    );
    page.on("response", (r) => {
      if (r.status() >= 400) append("net.jsonl", { kind: "http", status: r.status(), url: r.url() });
    });
  };
  context.pages().forEach(attach);
  context.on("page", attach);
};

// ------------------------------------------------------------- CDP clients

/** Connect, hand the caller the context, then detach without killing anything. */
const withContext = async (fn) => {
  const { state } = await requireLive();
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${state.port}`);
  try {
    const context = browser.contexts()[0];
    return await fn(context, state);
  } finally {
    // For a CDP *connection* this detaches only — the daemon's browser lives on.
    await browser.close().catch(() => {});
  }
};

const isWalletUI = (url) => url.startsWith("chrome-extension://") || url.startsWith("devtools://");

/** Enforced, not advisory: the agent drives the dapp, you sign the popup. */
const assertNotWalletUI = (page) => {
  if (isWalletUI(page.url()))
    die(
      "effigy: refusing to interact with wallet/extension UI.\n" +
        "        The agent drives the dapp; you sign or reject the popup by hand.\n" +
        "        (Read-only inspection is fine: `effigy shot --tab N` / `effigy text --tab N`.)",
    );
};

// ----------------------------------------------------------- page dialogs

/*
 * Playwright dismisses any JS dialog nobody listens for, and the daemon holds a
 * connection to every page for the window's whole life. So a button guarded by
 * `confirm()` (router Reboot, "Delete this?") gets an automatic "Cancel" and
 * looks like a dead click. Answering the real dialog from a client would race
 * the daemon's dismissal (see the unhandledRejection note in the daemon), so
 * `--accept-dialogs` never lets one open: it replaces confirm/alert/prompt in
 * every frame with stand-ins that answer at once and log what they were asked.
 * The stand-ins last until that document navigates away, so a confirm() that
 * fires after a fetch still gets accepted.
 */
const installDialogAnswers = async (page, promptText) => {
  for (const frame of page.frames()) {
    await frame
      .evaluate((answer) => {
        const w = window;
        // Each click sets its own prompt answer, even when an earlier click on
        // this document already installed the stand-ins.
        w.__effigyPromptAnswer = answer;
        if (w.__effigyDialogs) return;
        w.__effigyDialogs = [];
        const note = (type, message, result) => {
          w.__effigyDialogs.push({ type, message: String(message ?? ""), result });
          return result;
        };
        w.confirm = (m) => note("confirm", m, true);
        w.alert = (m) => void note("alert", m, null);
        w.prompt = (m, d) => note("prompt", m, w.__effigyPromptAnswer ?? d ?? "");
      }, promptText ?? null)
      .catch(() => {}); // cross-origin or detached frames: nothing to install
  }
};

/** Dialogs the stand-ins answered since the last call, oldest first. */
const takeDialogLog = async (page) => {
  const out = [];
  for (const frame of page.frames()) {
    const got = await frame.evaluate(() => (window.__effigyDialogs ?? []).splice(0)).catch(() => []);
    out.push(...got);
  }
  return out;
};

const describeDialog = ({ type, message, result }) =>
  `dialog: ${type} "${message.replace(/\s+/g, " ").slice(0, 160)}"` +
  (type === "confirm" ? " -> accepted" : type === "prompt" ? ` -> answered "${result}"` : "");

// ----------------------------------------------------------------- tab leases

const leaseFile = (key) => path.join(paths.leases, `${key}.json`);
const readLease = (key = SESSION) => {
  try {
    return JSON.parse(fs.readFileSync(leaseFile(key), "utf8"));
  } catch {
    return null;
  }
};
/** One file per session — concurrent sessions never write the same file. */
const writeLease = (key, data) => {
  fs.mkdirSync(paths.leases, { recursive: true });
  fs.writeFileSync(leaseFile(key), JSON.stringify(data, null, 2));
};
const allLeases = () => {
  try {
    return fs
      .readdirSync(paths.leases)
      .filter((f) => f.endsWith(".json"))
      .map((f) => ({ key: f.replace(/\.json$/, ""), ...JSON.parse(fs.readFileSync(path.join(paths.leases, f), "utf8")) }));
  } catch {
    return [];
  }
};

/**
 * A tab's identity has to survive navigation, reordering, and other sessions
 * opening and closing tabs around it — so leases key on the CDP targetId, not
 * on an index into `context.pages()`.
 */
const targetIdOf = async (context, page) => {
  const cdp = await context.newCDPSession(page);
  try {
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    return targetInfo.targetId;
  } finally {
    await cdp.detach().catch(() => {});
  }
};
/** Target ids of every open tab, fetched once (one CDP round trip per tab). */
const liveTargetIds = async (context) => {
  const ids = await Promise.all(
    context
      .pages()
      .filter((p) => !p.isClosed())
      .map((p) => targetIdOf(context, p).catch(() => null)),
  );
  return new Set(ids.filter(Boolean));
};
const LEASE_TTL = process.env.EFFIGY_LEASE_TTL_HOURS ? Number(process.env.EFFIGY_LEASE_TTL_HOURS) * 3_600_000 : LEASE_TTL_MS;

/**
 * Every lease on this profile, judged (see lib/leases.mjs). With no live window
 * there are no tabs, so every other session's lease is `gone`.
 */
const judgedLeases = async () => {
  const rows = allLeases();
  if (!rows.length) return [];
  const state = readState();
  let ids = new Set();
  if (state && (await probe(state)).info) await withContext(async (context) => void (ids = await liveTargetIds(context)));
  return classifyLeases(rows, ids, { self: SESSION, ttlMs: LEASE_TTL });
};
/** Delete the lease files of sessions that no longer hold a tab. */
const dropLeases = (rows) => rows.forEach((l) => fs.rmSync(leaseFile(l.key), { force: true }));
const describeHolder = (l) => `${l.key} (used ${idleLabel(l.idleMs)} ago)`;

const pageByTarget = async (context, targetId) => {
  for (const p of context.pages()) {
    if (p.isClosed()) continue;
    if ((await targetIdOf(context, p).catch(() => null)) === targetId) return p;
  }
  return null;
};

/** Open this session's tab and label it, so you can see who owns what. */
const claimPage = async (context) => {
  const page = await context.newPage();
  const now = new Date().toISOString();
  writeLease(SESSION, { targetId: await targetIdOf(context, page), claimedAt: now, usedAt: now });
  await page
    .evaluate((s) => {
      document.title = `effigy · ${s} · idle`;
      document.body.innerHTML =
        `<pre style="font:14px ui-monospace,monospace;color:#888;padding:2rem">effigy tab leased by session ${s}</pre>`;
    }, SESSION)
    .catch(() => {});
  return page;
};

/**
 * Which page a command acts on: this session's leased tab, claimed on first use
 * and re-claimed if it was closed. You may run many sessions at once; without the
 * lease, session A's `goto` would yank the page session B was mid-read on.
 *
 * `--tab N` indexes the `effigy tabs` listing exactly, for deliberately looking
 * at someone else's tab (or the wallet's).
 */
const pickPage = async (context) => {
  const n = flag("tab");
  if (n !== undefined) {
    const p = context.pages()[Number(n)];
    if (!p) die(`effigy: no tab ${n} (see: effigy tabs)`);
    return p;
  }
  const lease = readLease();
  if (lease) {
    const p = await pageByTarget(context, lease.targetId);
    if (p) {
      // Last use is what separates a session mid-task from one that ended.
      writeLease(SESSION, { ...lease, usedAt: new Date().toISOString() });
      return p;
    }
  }
  return claimPage(context);
};

const commands = {
  up,
  __daemon: daemon,

  async down() {
    const state = readState();
    // Shared profiles are shared: taking the window down takes every other
    // session's tab with it, so say so rather than doing it silently.
    // Only a session with an open, recently used tab counts. Leases left by
    // sessions that ended are dropped here, not obeyed.
    const judged = await judgedLeases();
    const holders = judged.filter((l) => l.state === "live");
    const stale = judged.filter((l) => l.state === "gone" || l.state === "abandoned");
    if (holders.length && !has("force"))
      die(
        `effigy: ${holders.length} other session(s) have open tabs on "${PROFILE}": ${holders.map(describeHolder).join(", ")}.\n` +
          `        \`effigy release\` gives up just your tab. \`effigy down --force\` closes the window on everyone.` +
          (stale.length ? `\n        (${stale.length} stale lease(s) from ended sessions are not counted.)` : ""),
      );
    if (stale.length) console.log(`down: dropped ${stale.length} stale lease(s): ${stale.map((l) => `${l.key} [${l.state === "gone" ? "tab gone" : `idle ${idleLabel(l.idleMs)}`}]`).join(", ")}`);
    if (!state) {
      fs.rmSync(paths.leases, { recursive: true, force: true });
      return console.log(`down: nothing running for "${PROFILE}"${await alsoUp("\n      ")}`);
    }
    try {
      process.kill(state.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 20 && (await cdpAlive(state.port, 300)); i++) await sleep(150);
    clearState();
    fs.rmSync(paths.leases, { recursive: true, force: true });
    // An ephemeral profile is a costume, not an identity — burn it on the way out.
    if (PROFILE.startsWith("eph-")) {
      fs.rmSync(paths.profile, { recursive: true, force: true });
      console.log(`down: profile=${PROFILE} (ephemeral — profile deleted)`);
      return;
    }
    console.log(`down: profile=${PROFILE}`);
  },

  /**
   * Hand the profile to the human: stop the automated window and reopen the
   * same profile as a plain browser process. No --remote-debugging-port, no
   * Playwright, no automation flags, so nothing is attached and the
   * page sees an ordinary browser (navigator.webdriver === false). effigy cannot
   * drive this window; quit it, then `effigy up` to take the profile back.
   */
  async hand() {
    const url = positional()[0];
    const state = readState();
    if (state) {
      const { info, hung } = await probe(state);
      if (hung) die(hungMessage(state));
      if (info) {
        // Same rule as `down`: only an open, recently used tab is someone mid-task.
        const live = (await judgedLeases()).filter((l) => l.state === "live");
        if (live.length && !has("force"))
          die(
            `effigy: ${live.length} other session(s) have open tabs on "${PROFILE}": ${live.map(describeHolder).join(", ")}.\n` +
              `        Wait for them, or \`effigy hand --force\` to close the automated window on everyone.`,
          );
        try {
          process.kill(state.pid, "SIGTERM");
        } catch {
          /* already gone */
        }
        for (let i = 0; i < 40 && (await cdpAlive(state.port, 300)); i++) await sleep(150);
      }
      clearState();
      fs.rmSync(paths.leases, { recursive: true, force: true });
    }
    if (!fs.existsSync(paths.profile)) die(`effigy: no profile at ${paths.profile}`);

    const marker = readCloneMarker(paths.profile);
    const browser = BROWSERS[marker?.browser || "chrome"] || BROWSERS.chrome;
    // Clones must run the binary they were cloned from (Keychain ACL, see BROWSERS).
    // Uncloned profiles were created by Playwright's bundled Chromium.
    const exe = marker
      ? browser.exe || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : chromium.executablePath();
    if (!fs.existsSync(exe)) die(`effigy: browser binary not found: ${exe}`);

    // Chrome holds a lock on the user-data-dir; the daemon's Chrome can take a
    // moment to release it after SIGTERM.
    for (let i = 0; i < 40 && fs.existsSync(path.join(paths.profile, "SingletonLock")); i++) await sleep(150);

    // A clone needs the same cookie-key switch here as under `up`, or this plain
    // launch deletes every session the profile holds (lib/clone-key.mjs).
    const child = spawn(exe, [`--user-data-dir=${paths.profile}`, ...(marker ? [HAND_DISABLE_SWITCH] : []), ...(url ? [url] : [])], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    fs.writeFileSync(paths.hand, JSON.stringify({ pid: child.pid, exe, at: new Date().toISOString() }));
    console.log(
      `hand: profile=${PROFILE} opened as plain ${marker ? browser.label : "Chromium"} (pid ${child.pid}), no automation attached.\n` +
        `      effigy cannot drive this window. Quit it, then \`effigy up --profile ${PROFILE}\` to take it back.`,
    );
  },

  async status() {
    const hand = readHand();
    if (hand) return console.log(`status: in your hands (plain browser pid ${hand.pid}, no automation). Quit it, then \`effigy up\`.`);
    const state = readState();
    if (!state) return console.log(`status: down (profile=${PROFILE})${await alsoUp()}`);
    const { info, hung } = await probe(state);
    if (hung) return console.log(`status: unresponsive (pid ${state.pid} alive, port ${state.port} silent)`);
    if (!info) {
      clearState();
      return console.log(`status: down — stale state cleared (pid ${state.pid} exited)${await alsoUp()}`);
    }
    const marker = readCloneMarker(paths.profile);
    console.log(
      [
        `status: up`,
        `profile:  ${state.profile}  (${state.profileDir})`,
        `cdp:      http://127.0.0.1:${state.port}`,
        `browser:  ${info.Browser}`,
        `pid:      ${state.pid}`,
        `since:    ${state.startedAt}`,
        `rabby:    ${state.rabby ?? (state.cloned ? "from the cloned profile" : "not loaded")}`,
        ...(marker
          ? [
              `clone:    from ${BROWSERS[marker.browser || "chrome"]?.label ?? "Chrome"} "${marker.from}", ${daysSince(marker.at) ?? "?"}d old` +
                (marker.carried?.judged ? `, ${marker.carried.live} cookies live after first boot (${marker.carried.expected} unexpired copied)` : ""),
            ]
          : []),
        `session:  ${SESSION}${readLease() ? " (holds a tab)" : " (no tab yet)"}`,
        ...[carryWarning(marker), cloneAgeNote(marker)].filter(Boolean),
      ].join("\n"),
    );
    await commands.tabs();
    const others = await alsoUp("");
    if (others) console.log(others);
  },

  async tabs() {
    await withContext(async (context) => {
      const pages = context.pages();
      if (!pages.length) return console.log("tabs: none");
      const owners = new Map(allLeases().map((l) => [l.targetId, l.key]));
      const rows = await Promise.all(
        pages.map(async (p, i) => {
          const owner = owners.get(await targetIdOf(context, p).catch(() => null));
          const tag = isWalletUI(p.url()) ? "(wallet ui) " : owner ? `<${owner}${owner === SESSION ? " — you" : ""}> ` : "";
          return `  [${i}] ${tag}${await p.title().catch(() => "")} — ${p.url()}`;
        }),
      );
      console.log("tabs:\n" + rows.join("\n"));
    });
  },

  /** Explicitly take a tab (pickPage does it lazily; this makes it visible). */
  async claim() {
    await withContext(async (context) => {
      const lease = readLease();
      const existing = lease && (await pageByTarget(context, lease.targetId));
      if (existing) return console.log(`claim: session ${SESSION} already holds a tab — ${existing.url()}`);
      await claimPage(context);
      console.log(`claim: session ${SESSION} took a new tab`);
    });
  },

  /** Give the tab back. Politeness, and it keeps the window from filling up. */
  async release() {
    const lease = readLease();
    if (!lease) return console.log(`release: session ${SESSION} holds no tab`);
    await withContext(async (context) => {
      const page = await pageByTarget(context, lease.targetId);
      // Never close the last tab: that closes the window and takes the daemon
      // (and every other session's browser) down with it.
      if (page && context.pages().length > 1) await page.close().catch(() => {});
      else if (page) await page.goto("about:blank").catch(() => {});
    });
    fs.rmSync(leaseFile(SESSION), { force: true });
    console.log(`release: session ${SESSION} let go of its tab`);
  },

  async leases() {
    const judged = await judgedLeases();
    if (!judged.length) return console.log(`leases: none on profile "${PROFILE}"${await alsoUp()}`);
    const state = readState();
    const windowUp = !!(state && (await probe(state)).info);
    // --prune: forget sessions whose tab is gone, and close the tab of any that
    // has sat unused past the TTL. A session that comes back simply re-claims.
    if (has("prune")) {
      const stale = judged.filter((l) => l.state === "gone" || l.state === "abandoned");
      const abandoned = stale.filter((l) => l.state === "abandoned");
      if (abandoned.length)
        await withContext(async (context) => {
          for (const l of abandoned) {
            const page = await pageByTarget(context, l.targetId);
            if (page && context.pages().length > 1) await page.close().catch(() => {});
          }
        });
      dropLeases(stale);
      console.log(`leases: pruned ${stale.length} on "${PROFILE}"${stale.length ? ` (${stale.map((l) => l.key).join(", ")})` : ""}`);
      return;
    }
    const describe = async (context, l) => {
      const who = `  ${l.key}${l.state === "self" ? " (you)" : ""}`;
      const page = context && (await pageByTarget(context, l.targetId));
      if (!page) return `${who}  [stale: tab gone]`;
      const tag = l.state === "abandoned" ? `[stale: idle ${idleLabel(l.idleMs)}]` : `[used ${idleLabel(l.idleMs)} ago]`;
      return `${who}  ${tag} ${await page.title().catch(() => "")} | ${page.url()}`;
    };
    const out = [];
    if (windowUp)
      await withContext(async (context) => {
        for (const l of judged) out.push(await describe(context, l));
      });
    else for (const l of judged) out.push(await describe(null, l));
    console.log(`leases on "${PROFILE}"${windowUp ? "" : " (window down)"}:\n` + out.join("\n"));
    if (judged.some((l) => l.state === "gone" || l.state === "abandoned"))
      console.log("stale leases do not block `effigy down`. Clear them: effigy leases --prune");
  },

  /**
   * Does this page look signed in? Loads it in this session's tab and exits 2 when
   * it does not, so a script (or an agent) can tell a stale clone from a bug
   * before doing anything that depends on the session.
   *   --expect-selector SEL   must be visible (something only a signed-in page has)
   *   --reject-text T         must not appear in the page text (case-insensitive)
   * With neither, it looks for a visible "Sign in" / "Log in" control and for a
   * redirect onto a login path.
   */
  async check() {
    const url = positional()[0];
    if (!url) die('usage: effigy check <url> [--expect-selector SEL] [--reject-text "Sign in"]');
    const expect = flag("expect-selector");
    const reject = flag("reject-text");
    const verdict = await withContext(async (context) => {
      const page = await pickPage(context);
      await page
        .goto(url, { waitUntil: "networkidle", timeout: Number(flag("timeout", 30_000)) })
        .catch(() => page.goto(url, { waitUntil: "load" }));
      await page.waitForTimeout(1500); // headers of single-page apps settle after load
      const problems = [];
      if (expect) {
        const seen = await page
          .locator(expect)
          .first()
          .waitFor({ state: "visible", timeout: 5000 })
          .then(() => true, () => false);
        if (!seen) problems.push(`expected selector not visible: ${expect}`);
      }
      if (reject) {
        const body = await page.locator("body").innerText().catch(() => "");
        if (body.toLowerCase().includes(reject.toLowerCase())) problems.push(`page text contains "${reject}"`);
      }
      if (!expect && !reject) {
        const control = await page.evaluate(() => {
          const words = /^(sign in|log in|login|sign up)$/i;
          for (const el of document.querySelectorAll("a, button, [role=button], [role=link]")) {
            const t = (el.innerText || "").trim();
            if (!words.test(t)) continue;
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return t;
          }
          return null;
        });
        if (control) problems.push(`visible "${control}" control`);
      }
      const loginPath = /(^|[/.-])(login|signin|sign-in|sign_in|auth|sso)([/?.-]|$)/i;
      const landed = new URL(page.url());
      if (loginPath.test(landed.hostname + landed.pathname) && !loginPath.test(url)) problems.push(`redirected to ${landed.origin}${landed.pathname}`);
      return { problems, landed: page.url() };
    });
    if (!verdict.problems.length) return console.log(`check: signed in (no sign-in markers)\n${verdict.landed}`);
    const marker = readCloneMarker(paths.profile);
    console.log(
      [
        `check: looks signed out: ${verdict.problems.join("; ")}`,
        verdict.landed,
        ...(marker
          ? [
              `clone is ${daysSince(marker.at) ?? "?"}d old. If you are signed in to this site in ${BROWSERS[marker.browser || "chrome"]?.label ?? "Chrome"} itself, re-take it:`,
              `  effigy down --profile ${PROFILE} && effigy clone --force --to ${PROFILE} && effigy up --profile ${PROFILE}`,
              `If it is still signed out after that, the site binds its session to the original browser. Sign in here once:`,
              `  effigy hand ${url} --profile ${PROFILE}`,
            ]
          : [`Sign in inside this profile once: effigy hand ${url} --profile ${PROFILE}`]),
      ].join("\n"),
    );
    process.exitCode = 2;
  },

  async goto() {
    const url = positional()[0];
    if (!url) die("usage: effigy goto <url> [--new] [--wait-for SELECTOR]");
    await withContext(async (context) => {
      // `--new` moves this session's lease to the new tab, so every later
      // command follows it instead of talking to the tab we just left.
      const page = has("new") ? await claimPage(context) : await pickPage(context);
      await page.bringToFront().catch(() => {});
      await page
        .goto(url, { waitUntil: "networkidle", timeout: Number(flag("timeout", 30_000)) })
        .catch(() => page.goto(url, { waitUntil: "load" }));
      const sel = flag("wait-for");
      if (sel) await page.waitForSelector(sel, { timeout: Number(flag("timeout", 30_000)) });
      console.log(`${page.url()}\n${await page.title()}`);
    });
  },

  async shot() {
    const out = positional()[0];
    if (!out) die("usage: effigy shot <out.png> [--full] [--tab N]");
    await withContext(async (context) => {
      const page = await pickPage(context);
      await fsp.mkdir(path.dirname(path.resolve(out)), { recursive: true });
      await page.screenshot({ path: out, fullPage: has("full") });
      console.log(path.resolve(out));
    });
  },

  async text() {
    await withContext(async (context) => {
      const page = await pickPage(context);
      const sel = flag("selector");
      const body = sel ? await page.locator(sel).first().innerText() : await page.locator("body").innerText();
      console.log(body.replace(/\n{3,}/g, "\n\n").trim());
    });
  },

  async click() {
    await withContext(async (context) => {
      const page = await pickPage(context);
      assertNotWalletUI(page);
      const sel = flag("selector");
      const target = sel ? page.locator(sel).first() : page.getByText(positional()[0] ?? "", { exact: false }).first();
      if (!sel && !positional()[0]) die('usage: effigy click "TEXT" | effigy click --selector SEL [--accept-dialogs]');
      const accept = has("accept-dialogs");
      if (accept) await installDialogAnswers(page, flag("dialog-text"));
      await target.click({ timeout: Number(flag("timeout", 10_000)) });
      await page.waitForTimeout(400);
      const answered = accept ? await takeDialogLog(page) : [];
      console.log([`clicked: ${sel ?? positional()[0]}`, ...answered.map(describeDialog), page.url()].join("\n"));
    });
  },

  async type() {
    const sel = flag("selector");
    const value = positional()[0];
    if (!sel || value === undefined) die('usage: effigy type --selector SEL "text" [--enter]');
    await withContext(async (context) => {
      const page = await pickPage(context);
      assertNotWalletUI(page);
      await page.locator(sel).first().fill(value);
      if (has("enter")) await page.keyboard.press("Enter");
      console.log(`typed into ${sel}`);
    });
  },

  async press() {
    const key = positional()[0];
    if (!key) die("usage: effigy press <Key>");
    await withContext(async (context) => {
      const page = await pickPage(context);
      assertNotWalletUI(page);
      await page.keyboard.press(key);
      console.log(`pressed ${key}`);
    });
  },

  async eval() {
    const js = positional()[0];
    if (!js) die("usage: effigy eval \"document.title\"");
    await withContext(async (context) => {
      const page = await pickPage(context);
      assertNotWalletUI(page);
      const result = await page.evaluate(`(async () => (${js}))()`).catch(() => page.evaluate(js));
      console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
    });
  },

  async wait() {
    const arg = positional()[0];
    if (!arg) die("usage: effigy wait <ms|selector>");
    await withContext(async (context) => {
      const page = await pickPage(context);
      if (/^\d+$/.test(arg)) await page.waitForTimeout(Number(arg));
      else await page.waitForSelector(arg, { timeout: Number(flag("timeout", 30_000)) });
      console.log(`waited: ${arg}`);
    });
  },

  async close() {
    await withContext(async (context) => {
      const page = await pickPage(context);
      await page.close();
      console.log("closed tab");
    });
  },

  console: () => tailLog("console.jsonl"),
  net: () => tailLog("net.jsonl"),

  async run() {
    const file = positional()[0];
    if (!file) die("usage: effigy run <script.mjs>   (default export: async ({context, page}) => {})");
    const mod = await import(path.resolve(file));
    await withContext(async (context) => {
      const page = await pickPage(context);
      const result = await mod.default({ context, page });
      if (result !== undefined) console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
    });
  },

  /**
   * Take a copy of a real Chrome profile's session state, so the effigy window
   * opens already logged into everything you are logged into.
   *
   * Why a copy and not the profile itself: Chrome locks a user-data-dir to one
   * process, so "just point at ~/Library/.../Chrome" would mean quitting his
   * daily browser for the duration. The clone is a snapshot — sessions in it age
   * out as they would anywhere, and `effigy clone --force` re-takes it.
   *
   * The clone MUST be launched with `--channel chrome`: macOS cookie values are
   * encrypted with a key held in the login Keychain under "Chrome Safe Storage",
   * and only the real Chrome binary is on that item's ACL. Playwright's bundled
   * Chromium asks for "Chromium Safe Storage" instead, gets nothing, and every
   * cookie decrypts to an empty string — a silent, total logout. `up` reads the
   * clone marker and picks the right binary on its own.
   */
  async clone() {
    const from = flag("from", "Default");
    const to = flag("to", flag("profile") || (PROFILE === "default" ? "real" : PROFILE));
    // --browser chrome|brave|edge. Default: chrome, unless Chrome has no profile dir and
    // exactly one other supported browser does.
    let browserName = flag("browser");
    if (!browserName) {
      const present = Object.entries(BROWSERS).filter(([, b]) => fs.existsSync(b.root)).map(([k]) => k);
      browserName = present.includes("chrome") || present.length !== 1 ? "chrome" : present[0];
    }
    const browser = BROWSERS[browserName];
    if (!browser) die(`effigy: unknown --browser "${browserName}". Known: ${Object.keys(BROWSERS).join(", ")}`);
    if (browser.exe && !fs.existsSync(browser.exe)) die(`effigy: ${browser.label} binary not found at ${browser.exe}`);
    const SRC_ROOT = browser.root;
    const src = path.join(SRC_ROOT, from);
    const dstRoot = path.join(ROOT, "profiles", to);
    const dst = path.join(dstRoot, "Default");

    if (!fs.existsSync(src)) {
      const avail = fs.existsSync(SRC_ROOT)
        ? fs
            .readdirSync(SRC_ROOT, { withFileTypes: true })
            .filter((e) => e.isDirectory() && fs.existsSync(path.join(SRC_ROOT, e.name, "Preferences")))
            .map((e) => e.name)
        : [];
      die(`effigy: no ${browser.label} profile "${from}". Available: ${avail.join(", ") || "(none)"}`);
    }
    const liveState = (() => {
      try {
        return JSON.parse(fs.readFileSync(path.join(ROOT, "state", `${to}.json`), "utf8"));
      } catch {
        return null;
      }
    })();
    // A state file whose daemon and port are both dead is left over from a crash,
    // not a window; refusing on it would make the clone impossible to refresh.
    if (liveState && ((await cdpAlive(liveState.port)) || pidAlive(liveState.pid)))
      die(`effigy: profile "${to}" has a window open. \`effigy down --profile ${to}\` first.`);
    if (liveState) fs.rmSync(path.join(ROOT, "state", `${to}.json`), { force: true });
    if (fs.existsSync(dst) && !has("force"))
      die(`effigy: "${to}" already exists. Re-take the snapshot with: effigy clone --to ${to} --force`);

    fs.rmSync(dstRoot, { recursive: true, force: true });
    fs.mkdirSync(dst, { recursive: true });

    let files = 0;
    const copyTree = async (relDir) => {
      const absSrc = path.join(src, relDir);
      for (const e of fs.readdirSync(absSrc, { withFileTypes: true })) {
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        if (skipEntry(rel)) continue;
        const s = path.join(src, rel);
        const d = path.join(dst, rel);
        if (e.isDirectory()) {
          fs.mkdirSync(d, { recursive: true });
          await copyTree(rel);
        } else if (e.isFile()) {
          if (SQLITE_FILES.has(rel) && (await copySqlite(s, d))) {
            files++;
            continue;
          }
          try {
            fs.copyFileSync(s, d);
            files++;
          } catch {
            /* files Chrome holds exclusively are not session state */
          }
        }
      }
    };
    await copyTree("");
    // Lives at the user-data-dir root, one level above the profile.
    try {
      fs.copyFileSync(path.join(SRC_ROOT, "Local State"), path.join(dstRoot, "Local State"));
    } catch {
      /* optional */
    }
    // Counted from the copy, so the first boot can tell whether the browser kept them.
    const cookies =
      (await cookieRowCounts(path.join(dst, "Cookies"))) ?? (await cookieRowCounts(path.join(dst, "Network", "Cookies")));
    writeCloneMarker(dstRoot, { from, at: new Date().toISOString(), browser: browserName, sourceRoot: SRC_ROOT, ...(cookies ? { cookies } : {}) });

    console.log(
      [
        `cloned: ${browser.label} "${from}" -> effigy profile "${to}"  (${files} files, ${mb(dirSize(dstRoot))})`,
        `        copied: cookies${cookies ? ` (${cookies.rows} rows, ${cookies.expected} unexpired)` : ""}, localStorage, IndexedDB, service workers, installed extensions`,
        `        left behind: saved passwords, autofill/cards, history, caches`,
        ``,
        `This is a second copy of your logged-in state at rest: ${dstRoot}`,
        `Wipe it any time with: rm -rf ${dstRoot}`,
        ``,
        `next: effigy up --profile ${to}        (uses the real ${browser.label} binary automatically — required to decrypt the cookies)`,
        `      effigy cookies --profile ${to}   (counts only, never values)`,
        `      effigy check <url> --profile ${to}   (exits 2 if a site you expect to be signed in to is not)`,
        ``,
        `Copied is not yet kept: the first \`up\` reports how many cookies the browser accepted.`,
      ].join("\n"),
    );
  },

  /**
   * Proof that a clone worked, without ever printing a session token: counts by
   * registrable-ish domain, values never touched.
   */
  async cookies() {
    await withContext(async (context) => {
      const all = await context.cookies();
      const host = flag("host");
      const rows = new Map();
      let shown = 0;
      for (const c of all) {
        const d = c.domain.replace(/^\./, "");
        if (host && !d.includes(host)) continue;
        shown++;
        const r = rows.get(d) ?? { n: 0, session: 0 };
        r.n++;
        if (!(c.expires > 0)) r.session++; // no expiry: gone when the browser quits
        rows.set(d, r);
      }
      const sorted = [...rows.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, Number(flag("n", 25)));
      const carried = readCloneMarker(paths.profile)?.carried;
      console.log(
        `cookies on "${PROFILE}": ${shown} across ${rows.size} domains${host ? ` matching "${host}" (${all.length} in the profile)` : ""}\n` +
          (carried?.judged
            ? `clone: ${carried.live} cookies live after the first boot, ${carried.expected} unexpired were copied${carried.ok ? "" : " (sessions LOST, see `effigy status`)"}\n`
            : "") +
          sorted.map(([d, r]) => `  ${String(r.n).padStart(4)}  ${d}${r.session ? `  (${r.session} session-only)` : ""}`).join("\n") +
          `\nA count is not a login: a site can hold cookies and still be signed out. Test one with \`effigy check <url>\`.`,
      );
    });
  },

  async setup() {
    await up();
    const state = readState();
    await withContext(async (context) => {
      const page = await pickPage(context);
      await page.goto("chrome://extensions/").catch(() => {});
    });
    console.log(
      [
        "",
        "one-time setup, in the window that just opened:",
        "  1. chrome://extensions — confirm Rabby is listed and enabled. Pin it.",
        "     (If it is missing, install Rabby from the Web Store into THIS profile;",
        "      the profile persists, so it only happens once.)",
        "  2. Open Rabby and import a wallet. Use a low-value / testnet wallet:",
        "     this profile is unencrypted on disk and an agent drives pages beside it.",
        "  3. Log into whatever else the flows need (Phala, faucets, dashboards).",
        "     Sessions live in the profile and survive `effigy down`.",
        "",
        `profile dir: ${state?.profileDir}`,
        "leave the window open (or `effigy up` again later — the logins persist).",
      ].join("\n"),
    );
  },

  help: () => console.log(HELP),
};

/**
 * The last `n` lines of a file, read backwards in chunks: a log can be large and
 * `readFileSync` on a multi-GB file hangs or throws past V8's string limit.
 */
const tailLines = (file, n) => {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return [];
  }
  try {
    const CHUNK = 1 << 16;
    let pos = fs.fstatSync(fd).size;
    let buf = Buffer.alloc(0);
    let count = 0;
    while (pos > 0 && count <= n) {
      const len = Math.min(CHUNK, pos);
      pos -= len;
      const chunk = Buffer.alloc(len);
      fs.readSync(fd, chunk, 0, len, pos);
      buf = Buffer.concat([chunk, buf]);
      for (const b of chunk) if (b === 10) count++;
    }
    const lines = buf.toString("utf8").split("\n").filter(Boolean);
    // Unless we read from byte 0, the first line is a fragment.
    return (pos > 0 ? lines.slice(1) : lines).slice(-n);
  } finally {
    fs.closeSync(fd);
  }
};

const tailLog = (name) => {
  const file = logFile(name);
  if (has("clear")) {
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.1`, { force: true });
    return console.log(`cleared ${name}`);
  }
  const n = Number(flag("n", 40));
  let lines = tailLines(file, n);
  if (lines.length < n) lines = [...tailLines(`${file}.1`, n - lines.length), ...lines];
  if (!lines.length) return console.log(`${name}: empty`);
  console.log(
    lines
      .map((l) => {
        try {
          const r = JSON.parse(l);
          return `${r.t.slice(11, 19)} ${r.level ?? r.kind}${r.status ? " " + r.status : ""} ${r.text ?? ""} ${r.url ?? ""}${r.suppressed ? ` (+${r.suppressed} identical in the minute before)` : ""}`.trim();
        } catch {
          return l;
        }
      })
      .join("\n") || `${name}: empty`,
  );
};

const HELP = `effigy — headed browser that remembers who you are
           profile: ${PROFILE}   session: ${SESSION}

  up [--port N] [--channel chrome] [--no-rabby] [--window-size W,H] [--ephemeral]
  setup                  one-time wallet/login bootstrap, with checklist
  status | tabs | leases [--prune] | down [--force]
  check <url> [--expect-selector SEL] [--reject-text T]   exit 2 if the page looks signed out
  clone [--from PROFILE] [--to NAME] [--browser chrome|brave|edge] [--force]
  cookies [--host H] [--n 25]   counts by domain, never values
  hand [url] [--force]   stop automation, reopen this profile as plain Chrome for you
  claim | release        take / give back this session's tab (lazy — rarely needed)
  goto <url> [--new] [--wait-for SEL]
  shot <out.png> [--full] [--tab N]
  text [--selector SEL] [--tab N]
  click "TEXT" | click --selector SEL  [--accept-dialogs [--dialog-text T]]
  type --selector SEL "text" [--enter]
  press <Key> | wait <ms|selector> | eval "js" | close
  console [--n 40] [--clear] | net [--n 40] [--clear]
  run <script.mjs>

global: --profile NAME, --as LABEL (override session), --tab N, --timeout MS

Concurrency: every Claude Code session automatically leases its own tab in the
window, so parallel sessions on one profile never steal each other's page.
--ephemeral gives this session a throwaway profile that is deleted on \`down\`.

The agent drives the dapp. Wallet popups are yours — effigy refuses to click them.`;

const fn = commands[command];
if (!fn) {
  console.log(HELP);
  process.exit(command ? 1 : 0);
}
// Playwright throws novel-length errors with call logs; an agent reading stdout
// wants the first line and a hint, not a stack through node internals.
try {
  await fn();
} catch (e) {
  const first = String(e?.message ?? e).split("\n")[0];
  die(`effigy ${command}: ${first}`);
}
