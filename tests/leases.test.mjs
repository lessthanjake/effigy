import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LEASE_TTL_MS, classifyLeases, idleLabel } from "../lib/leases.mjs";

const now = Date.parse("2026-12-09T00:00:00Z");
const ago = (ms) => new Date(now - ms).toISOString();
const H = 3_600_000;

test("leases are judged by tab and by last use", () => {
  const leases = [
    { key: "me", targetId: "T1", usedAt: ago(10 * 24 * H) },
    { key: "working", targetId: "T2", usedAt: ago(5 * 60_000) },
    { key: "closedTab", targetId: "T3", usedAt: ago(60_000) },
    { key: "walkedAway", targetId: "T4", usedAt: ago(8 * 24 * H) },
  ];
  const judged = classifyLeases(leases, new Set(["T1", "T2", "T4"]), { self: "me", now });
  assert.deepEqual(
    judged.map((l) => [l.key, l.state]),
    [
      ["me", "self"],
      ["working", "live"],
      ["closedTab", "gone"],
      ["walkedAway", "abandoned"],
    ],
  );
  // Only `live` blocks `down`.
  assert.deepEqual(judged.filter((l) => l.state === "live").map((l) => l.key), ["working"]);
});

test("a lease written before usedAt existed falls back to claimedAt", () => {
  const [fresh] = classifyLeases([{ key: "a", targetId: "T", claimedAt: ago(H) }], new Set(["T"]), { self: "me", now });
  assert.equal(fresh.state, "live");
  const [old] = classifyLeases([{ key: "a", targetId: "T", claimedAt: ago(LEASE_TTL_MS + H) }], new Set(["T"]), { self: "me", now });
  assert.equal(old.state, "abandoned");
  const [undated] = classifyLeases([{ key: "a", targetId: "T" }], new Set(["T"]), { self: "me", now });
  assert.equal(undated.state, "abandoned");
});

test("with no window, every other session's lease is gone", () => {
  const judged = classifyLeases([{ key: "a", targetId: "T", usedAt: ago(1000) }], new Set(), { self: "me", now });
  assert.equal(judged[0].state, "gone");
});

test("idleLabel", () => {
  assert.equal(idleLabel(20_000), "<1m");
  assert.equal(idleLabel(5 * 60_000), "5m");
  assert.equal(idleLabel(5 * H), "5h");
  assert.equal(idleLabel(8 * 24 * H), "8d");
  assert.equal(idleLabel(Infinity), "unknown");
});

// The CLI against an empty HOME: no browser is launched by any of these.
const cli = (home, ...args) =>
  spawnSync(process.execPath, [new URL("../effigy.mjs", import.meta.url).pathname, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, EFFIGY_PROFILE: "", EFFIGY_LEASE: "", CLAUDE_CODE_SESSION_ID: "" },
  });
const home = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "effigy-home-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("down drops leases left by ended sessions and does not refuse", (t) => {
  const dir = home(t);
  const leases = path.join(dir, ".effigy", "state", "p.leases");
  fs.mkdirSync(leases, { recursive: true });
  fs.writeFileSync(path.join(leases, "ghostA.json"), JSON.stringify({ targetId: "X", claimedAt: ago(0) }));
  fs.writeFileSync(path.join(leases, "ghostB.json"), JSON.stringify({ targetId: "Y", claimedAt: ago(0) }));
  const r = cli(dir, "down", "--profile", "p", "--as", "me");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dropped 2 stale lease\(s\)/);
  assert.match(r.stdout, /nothing running for "p"/);
  assert.equal(fs.existsSync(leases), false);
});

test("leases on a profile with no window lists them as stale; --prune clears them", (t) => {
  const dir = home(t);
  const leases = path.join(dir, ".effigy", "state", "p.leases");
  fs.mkdirSync(leases, { recursive: true });
  fs.writeFileSync(path.join(leases, "ghost.json"), JSON.stringify({ targetId: "X", claimedAt: ago(0) }));
  const listed = cli(dir, "leases", "--profile", "p", "--as", "me");
  assert.match(listed.stdout, /window down/);
  assert.match(listed.stdout, /ghost\s+\[stale: tab gone\]/);
  const pruned = cli(dir, "leases", "--prune", "--profile", "p", "--as", "me");
  assert.match(pruned.stdout, /pruned 1 on "p" \(ghost\)/);
  assert.deepEqual(fs.readdirSync(leases), []);
});

test("a state file whose daemon is dead is not reported as another live profile", (t) => {
  const dir = home(t);
  const state = path.join(dir, ".effigy", "state");
  fs.mkdirSync(state, { recursive: true });
  // Port 1 never answers CDP; pid 1 is irrelevant to the listing.
  fs.writeFileSync(path.join(state, "old.json"), JSON.stringify({ profile: "old", port: 1, pid: 999_999 }));
  const r = cli(dir, "status");
  assert.equal(r.stdout.trim(), "status: down (profile=default)");
});

test("the test helper runs the same file the CLI symlink points at", () => {
  const out = execFileSync(process.execPath, [new URL("../effigy.mjs", import.meta.url).pathname, "help"], { encoding: "utf8" });
  assert.match(out, /leases \[--prune\]/);
  assert.match(out, /check <url>/);
});
