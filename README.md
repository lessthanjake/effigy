# effigy

A headed browser that remembers who you are.

effigy runs a Chromium window that Playwright launches against a persistent profile
and exposes on a fixed CDP port. Log that profile into a site once and every later
run inherits the session. A daemon holds the window; each command is a short-lived
client that connects, acts, and disconnects.

Wallets were the first use, not the only one. What effigy provides is a browser that
is still logged in tomorrow. Most profiles will never load a wallet
(`effigy up --no-rabby`). When you want the opposite, a clean anonymous visitor with
no window, use a plain headless Playwright script instead.

```
effigy clone                                 # once: take a snapshot of your real Chrome sessions
effigy up --profile real                     # boot the window
effigy goto https://cloud.phala.network/dashboard   # already logged in
effigy shot /tmp/dash.png --full
effigy text | head -40
effigy console --n 20
```

## Logins and parallel sessions

**Your existing logins carry over.** `effigy clone` snapshots a real Chrome profile
(cookies, localStorage, IndexedDB, service workers, installed extensions) into an
effigy profile. Verified: 3642 cookies across 741 domains, `github.com` reporting the
signed-in account, a Phala dashboard rendering a logged-in workspace. Your daily
Chrome is never driven and never locked. The first `up` after a clone reports how many
cookies the browser kept, and `effigy check <url>` tells you whether a given site is
still signed in.

**Several agent sessions can share the window.** Each session leases its own tab,
keyed on `CLAUDE_CODE_SESSION_ID`, so parallel agents work in one logged-in window
without taking over each other's page. The MCP extension bridge could not do this:
one extension, N relay ports, and whichever connected last won.

## Install

Requires **macOS** (Chrome's profile layout and the Keychain-backed cookie
encryption are macOS-specific) and **Node ≥ 20.11** (`import.meta.filename`).

```
git clone https://github.com/lessthanjake/effigy.git ~/.claude/tools/effigy
cd ~/.claude/tools/effigy
npm install                                   # one dep: playwright (~150MB Chromium)
ln -sf "$PWD/effigy.mjs" ~/.local/bin/effigy  # or anywhere on PATH
ln -sfn "$PWD/skill" ~/.claude/skills/effigy  # Claude Code skill (see below)
effigy help
effigy clone --browser brave                  # or chrome | edge: snapshot your logged-in sessions
```

### Claude Code skill

`skill/SKILL.md` teaches a Claude Code session how to drive effigy: install check,
`--profile real`, flag order, click-by-coordinate fallback, the rules. The symlink
above makes it show up in every session on this machine; nothing else to register.
Sharing the skill alone is not enough. The recipient also installs this repo and
clones *their own* browser profile. Profiles under `~/.effigy/` are identities and
are never shared.

Also expected:

- **The browser you cloned from**: Chrome (`/Applications/Google Chrome.app`), Brave
  or Edge. A cloned profile's cookies are Keychain-encrypted for that one binary and
  will not decrypt under any other; `up` launches the source browser automatically.
  Uncloned profiles use Playwright's bundled Chromium and need none of them.
- **`/usr/bin/sqlite3`**, which ships with macOS. It snapshots the cookie DB
  consistently while Chrome is running. Without it the clone falls back to a plain
  file copy, which can catch a half-written page.
- **Rabby**, only if you want a wallet in an uncloned profile. Cloned profiles bring
  whatever extensions the source profile had.

Nothing is written outside `~/.effigy/` (profiles, logs, lease state) and the symlink.
There is no config file, no daemon at login, and no MCP registration.

## Why it exists

The Playwright MCP `--extension` bridge drives the real Chrome through a websocket
relay whose port is reassigned every time the MCP server restarts. The extension keeps
pointing at the dead port, so mid-flow every call dies with *"Target page, context or
browser has been closed"*, and only a manual re-handshake on the Chrome side
(extension icon, then Connect) revives it. Fine for one action; unusable across a
multi-step flow.

effigy has no relay. There is nothing to re-handshake and no port to go stale, and it
never touches the daily-driver Chrome profile, which is locked by the running Chrome
and must never be used here. Hence a separate `userDataDir`.

|                       | headless script | **effigy** | Playwright MCP `--extension` |
|-----------------------|-----------------|------------|------------------------------|
| headed                 | no             | **yes**    | yes                          |
| carries your sessions  | no             | **yes**    | yes (your real Chrome)       |
| wallet available       | no             | **yes**    | yes                          |
| survives restarts      | n/a            | **yes**    | no, this is the failure mode |
| parallel agent sessions| n/a            | **yes**, one tab each | no, one extension, N relays |

## Wallet popups are off limits

effigy **refuses to click or type into any `chrome-extension://` page.** The agent
drives the dapp and may initiate a transaction; the Rabby popup is yours to sign or
reject. `assertNotWalletUI()` enforces this. Read-only inspection of wallet UI
(`shot --tab N`, `text --tab N`) is allowed, so an agent can report *what* is being
asked for without touching it.

## Cloning a real browser profile

```
effigy clone [--browser chrome|brave|edge] [--from Default] [--to real] [--force]
effigy up --profile real
effigy cookies --profile real          # counts by domain, never values
effigy check https://github.com/settings/profile --profile real   # exits 2 if signed out
```

`--browser` defaults to Chrome, or to the single other supported browser present when
Chrome has no profile directory (a Brave-only Mac clones from Brave without the flag).

Carried: cookies, Local/Session Storage, IndexedDB, service worker databases,
installed extensions (Rabby included, with its vault).
**Left behind on purpose:** saved passwords (`Login Data`), autofill and card
numbers (`Web Data`), history, and every cache. A logged-in browser needs none of
them, since the cookies already carry the sessions, so the clone does not put your
password store in a second place on disk.

It is a **snapshot**, a few GB, at `~/.effigy/profiles/real`. Sessions in it age out
like any others; `effigy clone --force` re-takes it. `effigy status` tells you how old
it is, and `up` and `status` both say so once it passes 7 days
(`EFFIGY_CLONE_STALE_DAYS`). Delete it any time: `rm -rf ~/.effigy/profiles/real`.

**Copied is not the same as kept.** `clone` records how many unexpired cookies it
copied. The first `up` asks the browser how many it accepted and prints the answer
(`sessions: kept. 4517 cookies live after the first boot`). If the browser discarded
them, `up`, `status` and `cookies` all carry a warning from then on. A cookie count
alone never proves a login, so test the site you care about:

```
effigy check <url> [--expect-selector SEL] [--reject-text "Sign in"]
```

It loads the page in your tab and exits 2 when the page looks signed out: the selector
you expected is not visible, the text you rejected is present, or (with neither flag) a
visible "Sign in" / "Log in" control or a redirect onto a login path.

### Cookies that do not survive a clone

Chrome 158 added `KeychainKeyProviderUserDataDirProtection`. With it on, cookies
encrypted in one user-data-dir do not decrypt in another, even under the same binary
and the same Keychain item, and Chrome deletes what it cannot decrypt. A clone is a
copy into another user-data-dir, so every clone came up signed out of everything:
4910 cookie rows copied, 0 left after the first launch (measured on 158.0.8127.109).

effigy launches cloned profiles with that feature disabled, under `up` and under
`hand` alike. It applies only to effigy's own profile directories; your daily Chrome
keeps the protection. What you give up is what the clone already gave up on purpose:
a copy of your sessions that decrypts outside the original profile directory.

Chrome honours only the last `--disable-features` switch, and Playwright passes its
own. The daemon strips Playwright's and passes one merged list
(`lib/clone-key.mjs`); `npm test` fails if a Playwright upgrade changes that list.
`npm run test:clone` boots a copied cookie DB on your real Chrome and fails if the
cookies are discarded, which is the test to run after a Chrome update.

Two things still do not carry, by design of the site and not of the copy:

- **Sessions bound to the original device or browser** (device-bound session
  credentials, or a server-side check on a fresh device). The cookies arrive and the
  site still asks you to sign in. `effigy check` tells you; sign in once inside the
  effigy profile with `effigy hand <url>`.
- **A sign-in you did with `effigy hand`** lives only in the effigy profile.
  `effigy clone --force` replaces the whole profile and takes that sign-in with it.

### Playwright defaults that break a clone

Playwright's defaults assume a throwaway browser. Two of them wipe a cloned profile.
Both are stripped via `ignoreDefaultArgs`; if you fork this launch code, keep them
stripped.

- **`--use-mock-keychain`**. macOS cookie values are encrypted with a key in the login
  Keychain. The mock keychain hands Chrome the wrong key, and Chrome's response to
  cookies it cannot decrypt is to **delete them**. The window comes up looking normal
  and every session is gone. This is how it was found: 3701 cookies in, 8 left.
- **`--disable-extensions`**. It beats `--load-extension`, so the wallet is simply
  absent and `chrome-extension://` URLs return `ERR_BLOCKED_BY_CLIENT`.

A cloned profile also **must** run the browser binary it was cloned from. Only that
binary is on the Keychain item's ACL. `up` detects the clone marker and does this
for you.

### Extensions that come across dead

`clone` copies a browser that is running, so an extension's "worker registered"
preference and Chrome's service-worker database can disagree. Chrome trusts the
preference, never registers the worker again, and the extension is installed but
dead: a wallet injects its provider into pages and then never answers, and its
content scripts log `Could not establish connection. Receiving end does not exist.`
on every tab. On each `up` of a cloned profile, effigy finds enabled extensions whose
manifest declares a background service worker but have no registration, and reloads
them from `chrome://extensions`. That registers the worker and leaves the extension's
storage (a wallet's vault included) untouched. `daemon.log` names what was repaired.

## One-time setup (uncloned profiles only)

```
effigy setup --profile work
```

Boots the window and prints a checklist:

1. **chrome://extensions**: confirm Rabby is listed and enabled, then pin it.
   effigy copies the newest Rabby it finds in your real Chrome profiles into
   `~/.effigy/extensions/` and loads it unpacked. The copy carries *code only*;
   a freshly loaded Rabby is an empty wallet. If it is missing, install Rabby from
   the Web Store into this profile; the profile persists, so it happens once.
2. **Import a wallet into that Rabby.** Use a low-value or testnet wallet. This
   profile is unencrypted on disk and an agent drives pages next to it.
3. **Log into whatever else the flows need.** Sessions live in the profile and
   survive `effigy down`.

Profiles are independent: `--profile work`, `--profile personal`, each with its
own logins, wallet, and port. `EFFIGY_PROFILE=work` sets it for a shell.
(zsh does not word-split unquoted vars, so `P="--profile x"; effigy status $P` passes
one mangled argument. Use the env var or spell the flag out.)

## Commands

| | |
|---|---|
| `clone [--browser chrome\|brave\|edge] [--from Default] [--to real] [--force]` | snapshot a real browser profile's sessions |
| `cookies [--host X] [--n 25]` | cookie counts by domain, never values; marks session-only cookies and repeats the clone's first-boot result |
| `check <url> [--expect-selector SEL] [--reject-text T]` | load a page and exit 2 if it looks signed out |
| `leases [--prune]` / `claim` / `release` | who owns which tab and how recently they used it; drop stale leases; take a tab; give it back |
| `up [--port N] [--channel chrome] [--no-rabby] [--window-size W,H] [--ephemeral]` | boot the daemon |
| `setup` | `up` + the one-time checklist |
| `status` / `tabs` / `down` | inspect / list tabs / stop. When the profile you asked about is down, `status` and `leases` name any other profile that is up |
| `hand [url] [--force]` | stop the automated window and reopen the same profile as a plain browser you drive yourself: no debugging port, no Playwright, no automation flags, so `navigator.webdriver` is false. effigy cannot drive it; quit it, then `up` to take the profile back |
| `goto <url> [--new] [--wait-for SEL]` | navigate (current tab, or a new one) |
| `shot <out.png> [--full]` | screenshot |
| `text [--selector SEL]` | visible text; cheaper than a screenshot for assertions |
| `click "TEXT"` / `click --selector SEL` `[--accept-dialogs [--dialog-text T]]` | click. Playwright cancels any JS `confirm()`/`alert()`/`prompt()` nobody answers, so a confirm-guarded button (Reboot, Delete) looks like a dead click. `--accept-dialogs` swaps those three for stand-ins in every frame before the click: confirm returns true, prompt returns `--dialog-text` or its default, and each one answered is printed as a `dialog:` line. They last until the page navigates |
| `type --selector SEL "text" [--enter]` | fill a field |
| `press <Key>` / `wait <ms\|selector>` / `close` | keyboard, waiting, close tab |
| `eval "js"` | evaluate in the page (expression or async IIFE body) |
| `console [--n 40] [--clear]` | errors/warnings the pages logged while nobody was watching. Identical lines within a minute collapse into one carrying `suppressed: N`; files roll over at 20MB |
| `net [--n 40] [--clear]` | failed requests and ≥400 responses |
| `run <script.mjs>` | escape hatch: `export default async ({context, page}) => {}` |

Global flags go after the command (`effigy goto URL --profile real`): `--profile NAME`, `--as LABEL` (override the auto session key),
`--tab N` (indexes the `tabs` listing), `--timeout MS`.

### Concurrency

Every command resolves to *this session's* tab, claimed on first use and re-claimed if
it was closed. Leases key on the CDP targetId, so they survive navigation and tab
reordering. `effigy tabs` marks each tab with its owner; `effigy down` refuses when
another session has an open tab it used in the last 24 hours (`--force` overrides).
Nothing runs when a session ends, so its lease file stays behind. Those are judged
by evidence and do not block: a lease whose tab is gone, or whose tab has sat unused
past the TTL (`EFFIGY_LEASE_TTL_HOURS`), is stale. `down` drops stale leases as it
goes, `effigy leases` labels them, and `effigy leases --prune` clears them (closing an
abandoned tab). A restarted window starts with no leases. Ports are allocated, not
assigned, so N profiles across N sessions never coordinate on a number, and two
sessions racing `up` on the same profile end up sharing one window rather than one
crashing on Chrome's profile lock.

`--ephemeral` gives a session a throwaway profile (`eph-<session>`), deleted on `down`,
for anonymous work that should not touch a real identity. Say it once; later
commands in that session find it.

The daemon attaches `console` and `net` listeners to every page as it opens, so the
log covers the whole session, including whatever happened while you were clicking
through a wallet popup with no client connected.

## Tests

```
npm test               # unit tests: native framing, assist queue, extension activation, lease judging, clone switches
npm run test:clone     # boots a copy of your Chrome cookie DB and fails if Chrome discards the cookies
npm run test:browser   # assist page commands against a local fixture (headless)
npm run test:native    # extension -> Native Messaging -> socket -> CLI, isolated profile
npm run test:dialogs   # click --accept-dialogs through the real CLI on an --ephemeral profile
```

The browser-based tests open their own throwaway profiles and never touch a cloned or
signed-in one. `test:native`, `test:dialogs` and `test:clone` show a window for a few
seconds. `test:clone` is the exception to "never touch": it copies your Chrome
`Default` cookie DB into a temporary effigy profile, counts rows, and deletes the copy.

## Where things live

```
~/.effigy/profiles/<name>     the user-data-dir: logins, wallet, extensions.  Never commit.
~/.effigy/state/<name>.json   pid, port, profile dir (deleted when the window closes)
~/.effigy/state/<name>.leases/  one file per session: its tab's target id, when it claimed it, when it last used it
~/.effigy/profiles/<name>/.effigy-clone.json   clone marker: source browser and profile, when, cookies copied, cookies kept on first boot
~/.effigy/logs/<name>/        daemon.log, console.jsonl, net.jsonl
~/.effigy/extensions/         Rabby, copied out of the real Chrome profile
```

## Troubleshooting

**"no daemon for profile X"**: run `effigy up`. If you closed the window, the daemon
exits and clears its own state; that message is the expected next step, not an error.

**Everything is signed out in a cloned profile**: run `effigy status`. A warning that
the clone lost its sessions on first boot means the browser discarded the copied
cookies; see "Cookies that do not survive a clone". An old clone with no warning has
aged out: `effigy down`, `effigy clone --force`, `effigy up`. One site signed out and
the rest fine means that site binds its session to the original browser:
`effigy hand <url>` and sign in there once.

**"down" says another session has an open tab**: it names the session and when it last
used the tab. Stale leases are never the reason; `effigy leases` shows which are which.

**"daemon exited immediately"**: the last lines of `daemon.log` are printed with it. The
usual cause is a profile already in use by another Chromium.

**"port N is already serving CDP for something else"**: pass `--port`, or find the
squatter. The default port is 9333, chosen to stay clear of the 9222 that everything
else grabs.

**Rabby is missing after `up`**: Playwright passes `--disable-extensions` by default,
which beats `--load-extension`. effigy strips it (and
`--disable-component-extensions-with-background-pages`) via `ignoreDefaultArgs`; if you
fork this launch code, keep that. Verify with
`curl -s localhost:9333/json/list | grep acmacodkjbdgmoleebolmdjonilkdbch`; a
`service_worker` target means it loaded. Chrome stable ≥137 dropped `--load-extension`
entirely, which is why uncloned profiles run Playwright's bundled Chromium and not
`--channel chrome`.

**A wallet or extension does nothing in a cloned profile** (MetaMask never pops up, the
console fills with `Receiving end does not exist`): its service worker was lost in the
clone. Restarting the window (`effigy down`, `effigy up`) runs the repair; see
"Extensions that come across dead" above.

**Collision with gstack `/browse`**: that daemon lingers and fights over CDP. `up` warns
when it sees one; kill it with `pkill -f 'gstack/browse/src/server.ts'`. One headed stack
at a time.

## Related

- A plain `chromium.launch()` screenshot script is still the right default when no
  session, wallet, or window is needed.
- Your project's own Playwright test suite is the assertion layer. effigy is for
  looking at pages; tests prove behavior.

## Experimental: assist a tab in ordinary Chrome

`effigy assist` adds a Chrome extension and Native Messaging transport. It can fill verified forms and keep a resumable generation queue in a user-selected tab, without launching another browser. Generation remains manual unless explicitly enabled. See [setup, scope and tests](docs/assist.md). Existing Effigy commands keep their original behavior.
