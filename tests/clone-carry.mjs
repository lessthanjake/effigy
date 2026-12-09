/**
 * Do cloned cookies survive a launch on this machine's Chrome?
 *
 * This is the check that would have caught Chrome 158: the clone copied every
 * cookie, the browser deleted them all on first boot, and nothing said so. It
 * builds the smallest profile that can show the problem (the source profile's
 * `Local State` and cookie DB, nothing else), boots it through the real CLI, and
 * reads the daemon's own carry check. Counts only; no cookie value is read.
 *
 * Shows a window for a few seconds. Needs Chrome with a "Default" profile that
 * holds at least a few dozen cookies; skips otherwise.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SRC = path.join(os.homedir(), "Library/Application Support/Google/Chrome");
const PROFILE = `carry-test-${process.pid}`;
const dir = path.join(os.homedir(), ".effigy", "profiles", PROFILE);
const cli = (...args) =>
  spawnSync(process.execPath, [new URL("../effigy.mjs", import.meta.url).pathname, ...args, "--profile", PROFILE, "--as", "carrytest"], {
    encoding: "utf8",
  });

if (!fs.existsSync(path.join(SRC, "Default", "Cookies")) || !fs.existsSync("/Applications/Google Chrome.app")) {
  console.log("SKIP: no Chrome Default profile to copy cookies from.");
  process.exit(0);
}

try {
  fs.mkdirSync(path.join(dir, "Default"), { recursive: true });
  fs.copyFileSync(path.join(SRC, "Local State"), path.join(dir, "Local State"));
  const db = path.join(dir, "Default", "Cookies");
  execFileSync("/usr/bin/sqlite3", [path.join(SRC, "Default", "Cookies"), `.backup '${db}'`]);
  const nowChrome = (Date.now() + 11_644_473_600_000) * 1000;
  const [rows, expected] = execFileSync(
    "/usr/bin/sqlite3",
    [`file:${db}?mode=ro`, `select count(*), coalesce(sum(is_persistent = 1 and expires_utc > ${nowChrome}), 0) from cookies`],
    { encoding: "utf8" },
  )
    .trim()
    .split("|")
    .map(Number);
  if (expected < 20) {
    console.log(`SKIP: the source profile has only ${expected} unexpired cookies; nothing to judge.`);
    process.exit(0);
  }
  const marker = path.join(dir, ".effigy-clone.json");
  fs.writeFileSync(marker, JSON.stringify({ from: "Default", at: new Date().toISOString(), browser: "chrome", sourceRoot: SRC, cookies: { rows, expected } }));

  const up = cli("up");
  assert.equal(up.status, 0, up.stderr || up.stdout);
  const carried = JSON.parse(fs.readFileSync(marker, "utf8")).carried;
  assert.ok(carried, "the daemon did not record a carry check");
  assert.equal(
    carried.ok,
    true,
    `Chrome kept ${carried.live} of ${expected} copied cookies. A browser update has changed how cookies are keyed again; see lib/clone-key.mjs.`,
  );
  assert.match(up.stdout, /sessions: kept/);

  // The count the browser reports through the CLI agrees with the daemon's.
  const cookies = cli("cookies", "--n", "1");
  const total = Number(/: (\d+) across/.exec(cookies.stdout)?.[1]);
  assert.ok(total >= expected * 0.5, cookies.stdout.split("\n")[0]);

  console.log(`PASS: ${carried.live} cookies live after first boot of a copied profile (${expected} unexpired copied, ${rows} rows).`);
} finally {
  cli("down", "--force");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(path.join(os.homedir(), ".effigy", "logs", PROFILE), { recursive: true, force: true });
}
