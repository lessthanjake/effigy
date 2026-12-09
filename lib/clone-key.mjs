/**
 * Launch switches that let a cloned profile keep its cookies.
 *
 * Chrome 158 ships a feature, `KeychainKeyProviderUserDataDirProtection`, under
 * which cookies encrypted in one user-data-dir do not decrypt in another, even
 * with the same binary and the same "Chrome Safe Storage" Keychain item. Chrome's
 * answer to cookies it cannot decrypt is to delete them: 4910 rows to 0 on the
 * first launch of a copied profile, 4576 kept with the feature disabled (measured
 * on 158.0.8127.109, 2026-12-08). The browser comes up looking fine and signed
 * out of everything.
 *
 * A clone is exactly that copy, made by the profile's owner, so effigy turns the
 * protection off for cloned profiles only. Every launch of a clone has to agree:
 * cookies written with the feature off use the plain Keychain key, and a later
 * launch with the feature on would delete those too. `up` and `hand` both take
 * their switch from here.
 *
 * Chrome honours only the LAST `--disable-features` on a command line, and
 * Playwright passes its own. So the daemon strips Playwright's switch (exact
 * string, via ignoreDefaultArgs) and passes one merged list instead. The list
 * below is a copy of Playwright's; tests/clone-key.test.mjs compares it with the
 * installed Playwright so a version bump cannot drift silently. If it did drift,
 * the strip would miss, both switches would be present, and ours (which still
 * names the protection) would win: cookies survive, Playwright's newer entries
 * are lost.
 */
export const USER_DATA_DIR_PROTECTION = "KeychainKeyProviderUserDataDirProtection";

/** `disabledFeatures` in playwright-core 1.64.1 (server/chromium/chromiumSwitches.ts). */
export const PLAYWRIGHT_DISABLED_FEATURES = [
  "AvoidUnnecessaryBeforeUnloadCheckSync",
  "DestroyProfileOnBrowserClose",
  "DialMediaRouteProvider",
  "GlobalMediaControls",
  "HttpsUpgrades",
  "LensOverlay",
  "MediaRouter",
  "PaintHolding",
  "ThirdPartyStoragePartitioning",
  "BlockOriginHeaderModificationOnRedirect",
  "AvoidCorsURLLoaderRestartOnRedirect",
  "Translate",
  "AutoDeElevate",
  "OptimizationHints",
  "NetworkTimeServiceQuerying",
  "AimEnabled",
  "msForceBrowserSignIn",
  "msEdgeUpdateLaunchServicesPreferredVersion",
];

const disable = (features) => `--disable-features=${features.join(",")}`;

/** The switch Playwright adds on its own; listed in ignoreDefaultArgs for clones. */
export const PLAYWRIGHT_DISABLE_SWITCH = disable(PLAYWRIGHT_DISABLED_FEATURES);

/** What the daemon passes for a cloned profile: Playwright's list plus the protection. */
export const CLONE_DISABLE_SWITCH = disable([...PLAYWRIGHT_DISABLED_FEATURES, USER_DATA_DIR_PROTECTION]);

/** What `effigy hand` passes for a cloned profile: a plain browser, protection off. */
export const HAND_DISABLE_SWITCH = disable([USER_DATA_DIR_PROTECTION]);

/**
 * Did the cloned cookies survive the first launch?
 *
 * `expected` is the number of unexpired persistent cookie rows in the source at
 * clone time; `live` is what the browser reports once its cookie store has
 * loaded. Some loss is normal (cookies expire between clone and boot), so only a
 * collapse counts. Small sources are not judged: a profile with a dozen cookies
 * proves nothing either way.
 */
export const carryVerdict = ({ expected, live }) => {
  if (!Number.isFinite(expected) || !Number.isFinite(live)) return { ok: true, judged: false };
  if (expected < 20) return { ok: true, judged: false };
  return { ok: live >= expected * 0.5, judged: true, expected, live };
};

/** Whole days since an ISO timestamp, or null when it does not parse. */
export const daysSince = (iso, now = Date.now()) => {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? Math.floor((now - t) / 86_400_000) : null;
};
