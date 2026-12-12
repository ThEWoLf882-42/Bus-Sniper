# Bus Sniper

Books a seat on bus-med.1337.ma the moment booking opens (on the hour).
Works on Windows, macOS and Linux. Needs **Node.js 22 or newer** - check with `node -v`.

- Windows / macOS: install the LTS version from https://nodejs.org
- Linux: the launcher uses Node 22 or newer if available. Otherwise it installs
  Node 22 through [nvm](https://github.com/nvm-sh/nvm#installing-and-updating)
  without sudo. The first install needs internet access and curl or wget.

## Start

| System  | Do this |
|---------|---------|
| Windows | Double-click `Start GUI.bat` |
| macOS   | First time: in Terminal, `chmod +x "Start GUI.command"`. Then double-click `Start GUI.command` (if macOS blocks it: right-click > Open) |
| Linux   | Run `bash start-gui.sh` |

A console window stays open (that's the bot: keep it open) and the GUI opens in a supported browser.

On Linux, run `bash start-gui.sh --setup-node` to install or verify Node without
opening the GUI. After the first install, open a new Bash or Zsh terminal to use
`node` and `npm`. To activate them in an already-open terminal, run the source
command printed by the launcher. With the default nvm directory it is
`. "$HOME/.nvm/nvm.sh"`.

**Auto-update:** if you got this folder with `git clone`, the start scripts run `git pull`
first, so you always start the latest version (offline or with local edits it just starts the
current one). To turn it off in a folder, create a file named `.no-auto-update` in it.
Terminal version: run `git pull` yourself.

## Use

The owner must first provide `access-public.pem` and a signed `access.json` for
your 42 login. Without a valid access file the app refuses to book.

1. **Log in**: click *Log in with 42*. A separate window of the selected browser opens
   (its own profile; your normal browsing isn't touched). Log in, tick *Remember me* if shown;
   the window closes by itself.
2. Click buses in the order you want them (#1 is tried first; #2 only if #1 fails or is full).
3. Press **Arm**. Keep the console open; the PC is kept awake while armed
   (a closed laptop lid can still put it to sleep).

Enable **Lock screen when the plan finishes** before arming to lock the
workstation when the plan ends, including if it fails. The GUI remembers your
choice. Dry runs and plans you stop manually skip the lock.

On a 1337 Linux workstation, launch the app from the desktop terminal so it can
use the desktop's locker. Run `node bus.mjs --test-screen-lock` to test the lock
immediately without signing in or booking a seat.

On macOS the launcher may need permission to send the system shortcut.
[Apple’s GUI scripting guide](https://developer.apple.com/library/archive/documentation/LanguagesUtilities/Conceptual/MacAutomationScriptingGuide/AutomatetheUserInterface.html)

Arming uses the displayed selection, then the booking engine checks the account
and departure. The GUI lets you arm as soon as routes load, even while your
ticket is still loading. If you arm immediately after the site lists your
departure, the engine can use that same lookup for up to 250 ms. For scheduled
trips, a fresh login check carries through to opening. If the site recovers
just before opening, the app can recheck a previously listed departure in
advance and send the booking request at opening. When it is waiting for a
departure to appear, the engine targets 2 ms between checks briefly around
opening and 20 ms during the rest of the booking window. If you press **Stop**
after the booking request was sent, the app waits for the reply.
The log shows how long the first request took to send after the departure was
ready, and how long the site took to respond.

If the site is down at booking time, the plan stays armed and starts recovery
checks every 100 ms while the site responds quickly. If a check takes longer,
the next one starts as soon as it finishes. The interval stays the same during
long outages. The app honors the site's `Retry-After` and uses a longer pause
when the site rate-limits a check without giving a wait time.
It retries the same trip until the departure time, or for up to 30 minutes
when the departure time is unknown. If a booking request may have gone through,
the app checks for an existing ticket as soon as the site allows it. It
verifies that no ticket appeared after the first request had time to settle
before sending another booking request. If it cannot confirm the outcome,
check **Your ticket** before starting a new plan.

The GUI shows your ticket number, assigned seat or waitlist position, and
departure. Open **Passenger list** to see assigned seats and the waitlist.
**Cancel ticket** asks for confirmation and is available while the bus site
allows cancellation for that ticket.

When the login expires (every 7 days) it renews by itself in the background while 42 still
remembers you; otherwise the login window pops up again, also ~1 minute before a bus opens.

The GUI and login window share a browser. The app prefers an open, supported
browser, then a supported default browser, then an installed fallback. It
supports Chrome, Brave, Chromium, Vivaldi, Opera and Firefox. If your default is
Edge, Safari or Arc, the app looks for a supported browser. If none is available,
the console prints the GUI link for you to open manually. To select a supported
browser yourself, set `BUS_BROWSER=/path/to/browser`.

## Terminal version

```
node bus.mjs            menu, then wait and book
node bus.mjs --list     show buses and opening times
node bus.mjs -r 152,120 book route 152, fallback 120
node bus.mjs --login    log in, then exit
node bus.mjs --lock-screen  lock the screen after a booking plan ends
node bus.mjs --12h      times as 9:00 PM (the GUI has a 12h/24h switch, top right)
node bus.mjs --help     all options
```

## Files

- `core.mjs`: booking engine (timing, clock sync, requests)
- `login.mjs`: login window
- `gui.mjs` + `gui.html`: GUI · `bus.mjs`: terminal version
- `cookie.txt` and `.login/` hold your login: don't share them
- `access.mjs`, `access-public.pem` and `access.json`: verifies the signed allowed-login list
- `manage-access.mjs`: owner tool for issuing access files

## Allowed logins (owner setup)

Access is tied to the 42 login returned by the bus site's authenticated endpoint.
The GUI, terminal, pasted cookies, login renewal and booking requests all use the
same access check. Missing, invalid, modified or expired access files are rejected.

On your own computer, run once:

```sh
node manage-access.mjs init
node manage-access.mjs add yourlogin
```

Replace the example names with the actual 42 logins. `init` saves the private
signing key in **`~/.bus-sniper-owner/` outside this project folder**, and puts
only the public key in `access-public.pem`. On Windows, the private directory is
`%USERPROFILE%\.bus-sniper-owner\`. Keep it private and backed up; never put it in
Git or in the folder you share. Recipients do not run `init`.

Add or remove individual logins on the owner computer without retyping the
existing list, then distribute the updated `access.json`:

```sh
node manage-access.mjs add friendlogin
node manage-access.mjs add anotherlogin thirdlogin
node manage-access.mjs remove friendlogin
node manage-access.mjs show
```

You can separate multiple logins with spaces or commas. `add` keeps existing
logins and ignores duplicates; `remove` keeps everyone else. Removing the last
login creates a signed empty list that denies everyone. The first `add` creates
the access file if needed. Both commands verify the existing signature before
changing the list. Access errors tell users to **Contact Aymane Gimi**.

Both commands keep the existing expiry. To set or renew it, use
`node manage-access.mjs add yourlogin --expires YYYY-MM-DD` with a future date;
it expires at 00:00 UTC on that date. A new list has no expiry unless specified.
Expiry uses the local clock. The older `issue` command is still available to
replace the entire list; it resets expiry unless `--expires` is supplied.

Share the application with `access-public.pem` and `access.json`; the signing
key is not needed to run it. Editing the signed login list, or signing with an
unrelated key while keeping the application's public key, invalidates access.
Deleting the access files does not disable the check. `manage-access.mjs` cannot
issue a valid replacement without your private key.

**Local protection is a deterrent.** Recipients control their computers: they
can rewrite the verifier, replace the public key, spoof requests, change the
clock or use an older unrestricted copy. An old signed access file also keeps
working until its expiry; removing a name from a new file cannot revoke copies
already distributed. Allowed users can share their authenticated sessions too.
For enforceable access and revocation, keep the booking engine and authorization
on a server you control. See [OWASP's authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html#verify-that-authorization-checks-are-performed-in-the-right-location).

Run the offline booking checks with `node --test`. The tests use temporary
access keys and a mock bus API.
