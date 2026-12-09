# effigy — notes for the agent driving it

`effigy` is a headed browser daemon with a persistent, usually *logged-in* profile.
You drive it from the shell; it is not an MCP server and has no tool schema.

## Driving it

```
effigy status                 # is a window up, whose tabs, how old the clone is, did its cookies survive
effigy check <url>            # exits 2 if the page looks signed out; run before trusting a session
effigy up --profile real      # boot (idempotent — safe if another session did it)
effigy goto <url> [--wait-for SEL]
effigy text | head -40        # cheaper than a screenshot for assertions
effigy shot /tmp/x.png --full # then Read the png — verify mechanics yourself
effigy console --n 20         # errors the pages logged while nobody was connected
```

`--profile real` is the cloned, signed-in identity: use it for anything behind a
login. Uncloned profiles are strangers and will show you sign-in pages.

## Rules

1. **Never `effigy down --force` on a shared profile.** Other agent sessions have tabs
   in that window; `--force` closes it on all of them. `effigy release` gives back
   only your tab. Plain `down` refuses only for a session with an open tab used in
   the last 24h, and names it; stale leases from ended sessions never block it. If
   it refuses, someone is there. Do not route around it.
2. **Never interact with `chrome-extension://` pages.** The tool refuses clicks and
   typing there; do not look for a way around it. The human signs wallet popups.
   Reading them (`shot --tab N`, `text --tab N`) is fine and often the useful move:
   report *what* is being asked for.
3. **Do not print cookie values, tokens, or page content from an authenticated
   session** beyond what the task needs. `effigy cookies` reports counts by domain
   for exactly this reason.
4. **Screenshot and Read before handing anything to the human.** Confirm it loaded,
   the console is clean, the thing you claim is there is there.
5. If a site's bot check refuses the human too (KSL's press-and-hold, for one), it is
   scoring the automated window itself: a debugging-port browser reports
   `navigator.webdriver === true` even without `--enable-automation`. Run
   `effigy hand <url>` and let the human do that part in the plain window; do not try
   to make the automated window look unautomated. `effigy up` refuses until they quit it.
6. If a page shows logged-out, check `effigy status` before assuming a bug: it reports
   the clone's age and whether the browser kept the cloned cookies on first boot. A
   stale snapshot and a discarded one both look exactly like a broken tool. One site
   signed out while others are fine is that site binding its session to the original
   browser: `effigy hand <url>` and let the human sign in once.

## Working on effigy itself

The daemon re-execs this file as `__daemon`; clients are short-lived CDP connections
(`connectOverCDP`, then `browser.close()` detaches without killing the window).

Four landmines, all found the hard way — keep the `ignoreDefaultArgs` list intact:

- Chrome 158's `KeychainKeyProviderUserDataDirProtection` makes cookies undecryptable
  outside the user-data-dir that wrote them, and Chrome deletes what it cannot
  decrypt: a clone went from 4910 cookies to 0 on first launch. Clones launch with
  the feature disabled, from `up` and from `hand` both (one launch without it wipes
  the profile). Chrome honours only the last `--disable-features`, so Playwright's
  own switch is stripped and one merged list is passed. All of it lives in
  `lib/clone-key.mjs`.
- `--use-mock-keychain` (Playwright default) makes Chrome fail to decrypt macOS
  cookies, and its response is to **delete them**. A cloned profile launched with it
  loses every session on first run, silently. Stripped for clones only.
- `--disable-extensions` (Playwright default) silently beats `--load-extension`;
  the wallet is simply absent and `chrome-extension://` returns `ERR_BLOCKED_BY_CLIENT`.
- Cloned profiles must run `channel: "chrome"` — only the real Chrome binary is on
  the Keychain item's ACL. Chrome ≥137 also dropped `--load-extension`, which is why
  uncloned profiles use Playwright's bundled Chromium instead.

Keep `chromiumSandbox: true` on the launch too. Playwright adds `--no-sandbox` unless that
option is exactly `true`, on macOS and with `channel: "chrome"` alike, which left the
signed-in, wallet-loaded window running unsandboxed against the open web. Verify with
`ps -axo command | grep profiles/<name> | grep -c -- --seatbelt-client` (should equal the
renderer count, never 0).

And one the clone itself causes: copying a running Chrome can leave Preferences
saying an extension's service worker is registered while the Service Worker
database has no such registration. Chrome trusts the preference and never
re-registers, so the extension is dead (a wallet that injects a provider and never
answers). `up` on a clone runs `repairExtensionWorkers`: enabled extensions whose
manifest declares `background.service_worker` but have no registration are reloaded
from chrome://extensions, which re-registers them and leaves their storage alone.
Which extensions break differs per clone.

Tab leases key on the CDP `targetId` (via `newCDPSession` → `Target.getTargetInfo`),
not on an index into `context.pages()` — indices reorder as other sessions open tabs.
Lease files are one-per-session so concurrent writers never touch the same file.

Verify changes against a live window, not by reading: boot, run a command of each
kind, check `effigy cookies` still returns thousands (a handful means a keychain or
cookie-key flag regressed), and take the daemon down. `npm run test:clone` does the
cookie half on a throwaway copy and is the first thing to run after a Chrome or
Playwright update.
