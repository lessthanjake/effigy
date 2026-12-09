import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  CLONE_DISABLE_SWITCH,
  HAND_DISABLE_SWITCH,
  PLAYWRIGHT_DISABLED_FEATURES,
  PLAYWRIGHT_DISABLE_SWITCH,
  USER_DATA_DIR_PROTECTION,
  carryVerdict,
  daysSince,
} from "../lib/clone-key.mjs";

const features = (sw) => sw.replace(/^--disable-features=/, "").split(",");

test("the copied feature list matches the installed Playwright", (t) => {
  // The daemon strips Playwright's --disable-features by exact string. If a
  // Playwright bump changes the list, this fails and the copy gets updated.
  const bundle = new URL("../node_modules/playwright-core/lib/coreBundle.js", import.meta.url);
  if (!fs.existsSync(bundle)) return t.skip("playwright-core is not installed");
  const src = fs.readFileSync(bundle, "utf8");
  const start = src.indexOf("disabledFeatures = [");
  assert.ok(start > 0, "disabledFeatures not found in playwright-core; its layout changed");
  const body = src.slice(start, src.indexOf("].filter(Boolean)", start));
  const installed = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("//"))
    .flatMap((line) => [...line.matchAll(/"([A-Za-z0-9]+)"/g)].map((m) => m[1]));
  assert.deepEqual(PLAYWRIGHT_DISABLED_FEATURES, installed);
});

test("a clone launches with one merged switch that names the protection", () => {
  assert.ok(features(CLONE_DISABLE_SWITCH).includes(USER_DATA_DIR_PROTECTION));
  for (const f of PLAYWRIGHT_DISABLED_FEATURES) assert.ok(features(CLONE_DISABLE_SWITCH).includes(f), f);
  assert.deepEqual(features(PLAYWRIGHT_DISABLE_SWITCH), PLAYWRIGHT_DISABLED_FEATURES);
  assert.deepEqual(features(HAND_DISABLE_SWITCH), [USER_DATA_DIR_PROTECTION]);
});

test("carryVerdict flags a collapse and tolerates ordinary loss", () => {
  assert.equal(carryVerdict({ expected: 4183, live: 4517 }).ok, true); // session cookies restored on top
  assert.equal(carryVerdict({ expected: 4183, live: 3900 }).ok, true); // some expired since the clone
  const lost = carryVerdict({ expected: 4183, live: 46 });
  assert.equal(lost.ok, false);
  assert.equal(lost.judged, true);
  assert.equal(carryVerdict({ expected: 4183, live: 0 }).ok, false);
});

test("carryVerdict does not judge what it cannot measure", () => {
  assert.deepEqual(carryVerdict({ expected: 12, live: 0 }), { ok: true, judged: false });
  assert.deepEqual(carryVerdict({ expected: undefined, live: 100 }), { ok: true, judged: false });
  assert.deepEqual(carryVerdict({ expected: 500, live: NaN }), { ok: true, judged: false });
});

test("daysSince counts whole days and rejects junk", () => {
  const now = Date.parse("2026-12-09T00:00:00Z");
  assert.equal(daysSince("2026-12-01T00:00:00Z", now), 8);
  assert.equal(daysSince("2026-12-08T12:00:00Z", now), 0);
  assert.equal(daysSince("not a date", now), null);
  assert.equal(daysSince(undefined, now), null);
});
