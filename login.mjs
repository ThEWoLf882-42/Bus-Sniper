// Log in to bus-med through a window of your default browser, then read the
// session cookie straight out of it. The window runs on its own profile in
// ./.login (your normal browsing is never touched); that profile remembers
// your 42 login, so later renewals can usually run invisibly.
// Works with Chrome-family browsers and Firefox. Needs Node 22+ (WebSocket).

import { spawn, execFileSync, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORIGIN, BusError, AccessError, checkAccessConfiguration, checkCookie } from './core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOST = new URL(ORIGIN).hostname;
const LOGIN_URL = `${ORIGIN}/api/auth/42`;

// ---------- which browser ----------

// One browser for everything (the GUI page and the login window), picked once
// per run: one that's already open (your default if several are), else your
// default browser, else the first installed fallback. Edge only if it's your
// default. BUS_BROWSER=/path/to/browser overrides all of this.
let chosen;
export function findBrowser() {
  if (chosen === undefined) chosen = pickBrowser();
  return chosen;
}

function pickBrowser() {
  if (process.env.BUS_BROWSER) return describe(process.env.BUS_BROWSER);
  let def = null;
  try { def = describe(defaultBrowserExe()); } catch {}
  const usable = b => !!b?.kind && existsSync(b.exe) && (b.name !== 'Edge' || def?.name === 'Edge');
  const open = runningBrowsers().filter(usable);
  const pick = open.find(b => b.name === def?.name) ?? open[0];
  if (pick) return { ...pick, open: true };
  if (usable(def)) return def;
  const fallback = fallbacks().map(describe).find(usable);
  return fallback ? { ...fallback, note: `${def?.name ?? 'your default browser'} can't be used for this` } : null;
}

// Open a page in the chosen browser (a new tab in your normal window), or
// with the system's default handler if there's no usable browser.
export function openInBrowser(url) {
  const b = findBrowser();
  const [cmd, args] = !b ? (process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]])
    // macOS: hand the URL to the running app instead of starting a second copy
    : process.platform === 'darwin' ? ['open', ['-a', b.exe.replace(/\.app\/.*$/, '.app'), url]]
    : [b.exe, [url]];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

// main browser processes with a window (Windows) / running (macOS, Linux)
const BROWSER_BINARY = /^(firefox(-bin|-esr)?|(google[- ])?chrome(-stable)?|chromium(-browser)?|brave([- ]browser)?|msedge|microsoft[- ]edge|vivaldi(-bin)?|opera|librewolf|waterfox|floorp)$/i;

function runningBrowsers() {
  let paths = [];
  try {
    if (process.platform === 'win32') {
      paths = run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.Path } | ForEach-Object { $_.Path }']).split(/\r?\n/);
    } else if (process.platform === 'darwin') {
      paths = run('ps', ['-axo', 'comm=']).split('\n').filter(p => /\.app\/Contents\/MacOS\/[^/]+$/.test(p));
    } else {
      paths = run('ps', ['-eo', 'args=']).split('\n')
        .filter(l => !/--type=|-contentproc/.test(l)) // skip helper/content processes
        .map(l => l.trim().split(/\s+/)[0])
        .map(p => p.match(/^\/snap\/([^/]+)\//) ? `/snap/bin/${p.split('/')[2]}` : p.startsWith('/') ? p : which(p));
    }
  } catch {
    return [];
  }
  const seen = new Set();
  return paths.map(p => p?.trim()).filter(p => p && BROWSER_BINARY.test(basename(p).replace(/\.exe$/i, '')))
    .map(describe).filter(b => b.kind && !seen.has(b.name) && seen.add(b.name));
}

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 });

function describe(exe) {
  if (!exe) return null;
  const file = basename(exe).replace(/\.exe$/i, '');
  // Arc, Safari, flatpak wrappers etc. can't be driven this way (kind: null)
  const name = file.match(/firefox|chromium|chrome|brave|edge|vivaldi|opera|librewolf|waterfox|floorp|safari/i)?.[0].toLowerCase() ?? file;
  const pretty = name[0].toUpperCase() + name.slice(1);
  const kind = /^(firefox|librewolf|waterfox|floorp)$/.test(name) ? 'firefox'
    : /^(chromium|chrome|brave|edge|vivaldi|opera)$/.test(name) ? 'chromium' : null;
  return { kind, name: pretty, exe };
}

function defaultBrowserExe() {
  if (process.platform === 'win32') {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\';
    let progId;
    for (const sub of ['UserChoiceLatest', 'UserChoice']) {
      try { progId = run('reg', ['query', key + sub, '/v', 'ProgId']).match(/ProgId\s+REG_SZ\s+(.+)/)?.[1].trim(); } catch {}
      if (progId) break;
    }
    const cmd = run('reg', ['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve']).match(/REG_(?:EXPAND_)?SZ\s+(.+)/)?.[1].trim();
    return cmd?.match(/^"([^"]+)"|^(\S+)/)?.slice(1).find(Boolean);
  }
  if (process.platform === 'darwin') {
    let id;
    try {
      const plist = join(homedir(), 'Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist');
      id = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', plist])).LSHandlers
        ?.find(h => h.LSHandlerURLScheme === 'https')?.LSHandlerRoleAll;
    } catch {
      const txt = run('defaults', ['read', 'com.apple.LaunchServices/com.apple.launchservices.secure', 'LSHandlers']);
      id = txt.match(/LSHandlerRoleAll\s*=\s*"?([^";\s]+)"?;\s*LSHandlerURLScheme\s*=\s*https;/)?.[1];
    }
    if (!id || /safari/i.test(id)) return '/Applications/Safari.app/Contents/MacOS/Safari';
    const known = MAC_APPS[id.toLowerCase()];
    const app = (known && ['/Applications', join(homedir(), 'Applications')].map(d => join(d, known)).find(existsSync))
      ?? run('mdfind', [`kMDItemCFBundleIdentifier == "${id}"c`]).split('\n').find(p => p.endsWith('.app'));
    if (!app) return null;
    return join(app, 'Contents/MacOS', run('defaults', ['read', join(app, 'Contents/Info'), 'CFBundleExecutable']).trim());
  }
  // Linux & co: the default browser's .desktop entry says what it runs
  const desktop = run('xdg-settings', ['get', 'default-web-browser']).trim();
  const entry = [join(homedir(), '.local/share/applications'), '/usr/local/share/applications', '/usr/share/applications',
    '/var/lib/snapd/desktop/applications'].map(d => join(d, desktop)).find(existsSync);
  const exec = entry && readFileSync(entry, 'utf8').match(/^Exec=(.*)$/m)?.[1];
  const bin = exec?.split(/\s+/).find(t => t && t !== 'env' && !t.includes('='));
  return bin && (bin.startsWith('/') ? bin : which(bin));
}

const MAC_APPS = {
  'com.google.chrome': 'Google Chrome.app', 'org.mozilla.firefox': 'Firefox.app', 'com.brave.browser': 'Brave Browser.app',
  'org.chromium.chromium': 'Chromium.app', 'com.microsoft.edgemac': 'Microsoft Edge.app', 'com.vivaldi.vivaldi': 'Vivaldi.app',
  'com.operasoftware.opera': 'Opera.app', 'org.mozilla.firefoxdeveloperedition': 'Firefox Developer Edition.app',
};

const which = bin => (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(d => join(d, bin)).find(existsSync);

// never Edge unless it's your default
function fallbacks() {
  if (process.platform === 'win32') {
    const bases = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    return ['Google/Chrome/Application/chrome.exe', 'BraveSoftware/Brave-Browser/Application/brave.exe', 'Mozilla Firefox/firefox.exe']
      .flatMap(rel => bases.map(base => join(base, rel)));
  }
  if (process.platform === 'darwin') {
    return ['Google Chrome.app/Contents/MacOS/Google Chrome', 'Brave Browser.app/Contents/MacOS/Brave Browser',
      'Firefox.app/Contents/MacOS/firefox', 'Chromium.app/Contents/MacOS/Chromium']
      .flatMap(rel => ['/Applications', join(homedir(), 'Applications')].map(base => join(base, rel)));
  }
  return ['google-chrome', 'google-chrome-stable', 'brave-browser', 'brave', 'firefox', 'chromium', 'chromium-browser']
    .map(which).filter(Boolean);
}

export const canLogin = () => typeof WebSocket !== 'undefined' && !!findBrowser();

// Renew the login: invisibly first (works while the login window's profile
// still remembers your 42 login), then with a window unless interactive=false.
// Resolves to the cookie header for bus-med.
export async function relogin({ interactive = true, deadline = Infinity, log = () => {}, signal } = {}) {
  checkAccessConfiguration();
  const left = () => deadline - Date.now();
  const b = findBrowser();
  if (b && existsSync(join(profileDir(b), OK_MARK))) {
    try {
      return await browserLogin({ silent: true, timeout: Math.min(25_000, left()), log, signal });
    } catch (e) {
      if (signal?.aborted || e instanceof AccessError || e instanceof FirefoxProfileBusy) throw e;
      log(`quiet renewal didn't work (${e.message})`);
    }
  }
  if (!interactive) throw new BusError('you need to log in again');
  return browserLogin({ silent: false, timeout: Math.min(5 * 60_000, left()), log, signal });
}

export async function browserLogin({ silent = false, timeout, log = () => {}, signal } = {}) {
  checkAccessConfiguration();
  if (typeof WebSocket === 'undefined') throw new BusError('the login window needs Node.js 22 or newer - update Node, or paste the cookie by hand');
  const browser = findBrowser();
  if (!browser) throw new BusError('no Chrome, Edge, Brave or Firefox found for the login window - install one, or paste the cookie by hand');
  if (!(timeout > 0)) throw new BusError('no time left to log in');
  const note = browser.note ? ` (${browser.note}, using ${browser.name})` : '';
  log(silent ? `renewing login in the background${note}` : `opened the login window in ${browser.name}${note} - log in with 42 there, it closes by itself when you're done`);

  const end = Date.now() + timeout;
  const b = await launchBrowser(browser, { headless: silent, url: LOGIN_URL, deadline: end, signal });
  try {
    let tried = '';
    while (Date.now() < end) {
      if (signal?.aborted) throw new BusError('login cancelled');
      if (!(await b.isOpen())) throw new BusError('the login window was closed');
      const cookie = (await b.cookies().catch(() => []))
        .filter(c => { const d = String(c.domain).replace(/^\./, ''); return HOST === d || HOST.endsWith(`.${d}`); })
        .map(c => `${c.name}=${c.value}`)
        .join('; ');
      if (cookie && cookie !== tried) {
        tried = cookie;
        if (await checkCookie(cookie)) {
          writeFileSync(join(profileDir(browser), OK_MARK), new Date().toISOString());
          return cookie;
        }
      }
      await sleep(1000);
    }
    throw new BusError(silent ? 'your 42 login is no longer remembered' : 'login timed out');
  } finally {
    await b.close();
  }
}

// ---------- browser drivers ----------

const profileDir = browser => join(HERE, '.login', browser.name.toLowerCase().replace(/\W+/g, '-'));
const OK_MARK = 'logged-in-once'; // quiet renewal is only worth trying after a real login

class FirefoxProfileBusy extends BusError {
  constructor() {
    super('Another Bus Sniper login is using Firefox. Finish or close that login, then try again.');
  }
}

// This named pipe prevents two Bus Sniper processes from starting Firefox
// against the same profile. Windows releases it if Node exits or crashes.
async function reserveFirefoxProfile(profile) {
  const path = (await realpath(profile)).toLowerCase();
  const id = createHash('sha256').update(path).digest('hex');
  const guard = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    guard.once('error', e => reject(e.code === 'EADDRINUSE' ? new FirefoxProfileBusy() : e));
    guard.listen(`\\\\.\\pipe\\bus-sniper-firefox-${id}`, resolve);
  });
  return () => new Promise(resolve => guard.close(resolve));
}

async function waitForFirefoxProfile(profile, deadline, signal) {
  // On Windows Firefox opens parent.lock exclusively. The file itself can
  // remain after exit, so check whether it is in use without changing it.
  for (;;) {
    signal?.throwIfAborted();
    try {
      const lock = await open(join(profile, 'parent.lock'), 'r');
      await lock.close();
      return;
    } catch (e) {
      if (e.code === 'ENOENT') return;
      if (e.code !== 'EBUSY') throw e;
      if (Date.now() >= deadline) throw new FirefoxProfileBusy();
    }
    await sleep(150);
  }
}

export async function launchBrowser(browser, { headless, url, deadline = Infinity, signal }) {
  const profile = profileDir(browser);
  mkdirSync(profile, { recursive: true });
  const windowsFirefox = browser.kind === 'firefox' && process.platform === 'win32';
  const release = windowsFirefox ? await reserveFirefoxProfile(profile) : async () => {};
  try {
    if (windowsFirefox) await waitForFirefoxProfile(profile, Math.min(deadline, Date.now() + 2500), signal);
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new BusError('no time left to log in');
    return await startBrowser(browser, { profile, headless, url, deadline, signal, release });
  } catch (e) {
    await release();
    throw e;
  }
}

async function startBrowser(browser, { profile, headless, url, deadline, signal, release }) {
  const port = await freePort();
  const driver = browser.kind === 'firefox' ? firefox : chromium;
  // Some launchers (Edge, Chrome on first run) hand off to another process and
  // exit right away, so the process is only watched for "couldn't start at all";
  // whether the window is still open is asked over the protocol instead.
  const proc = spawn(browser.exe, driver.args({ profile, port, headless, url }), { stdio: 'ignore' });
  let failed = null;
  proc.on('error', e => (failed = e));
  let closed = false;
  const exited = new Promise(resolve => proc.once('close', () => { closed = true; resolve(); }));
  const stopProcess = async () => {
    if (closed || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
    if (browser.kind === 'firefox' && process.platform === 'win32') {
      // This is the launcher for the isolated window we just spawned. Include
      // its child browser if graceful shutdown did not finish.
      await new Promise(resolve => execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'],
        { timeout: 2500, windowsHide: true }, () => resolve()));
    } else proc.kill();
    await settleWithin(exited, 1500);
  };
  let conn;
  try {
    conn = await driver.connect(port, url, () => {
      if (signal?.aborted) return new BusError('login cancelled');
      if (Date.now() >= deadline) return new BusError('login timed out');
      if (failed) return failed;
      if (browser.kind === 'firefox' && closed) return new BusError('the login browser closed during startup');
      return null;
    });
  } catch (e) {
    await stopProcess();
    throw new BusError(`could not start ${browser.name} (${failed?.message ?? e.message})`);
  }
  let closing;
  return {
    isOpen: () => driver.isOpen(conn).catch(() => false),
    cookies: () => driver.cookies(conn),
    close() {
      closing ??= (async () => {
        try {
          const quit = driver.quit(conn).catch(() => {});
          await settleWithin(browser.kind === 'firefox' ? exited : quit, 4000);
          conn.close();
          await stopProcess();
        } finally {
          await release();
        }
      })();
      return closing;
    },
  };
}

// Chrome DevTools Protocol
const chromium = {
  args: ({ profile, port, headless, url }) => [
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--window-size=520,800',
    ...(headless ? ['--headless=new', url] : [`--app=${url}`]),
  ],
  async connect(port, url, failed) {
    const info = await retry(() => fetch(`http://127.0.0.1:${port}/json/version`).then(r => r.json()), 20_000, failed);
    return rpc(info.webSocketDebuggerUrl);
  },
  isOpen: async conn => (await conn.send('Target.getTargets')).targetInfos.some(t => t.type === 'page'),
  cookies: async conn => (await conn.send('Storage.getCookies')).cookies,
  quit: conn => conn.send('Browser.close'),
};

// WebDriver BiDi (Firefox)
const FIREFOX_PREFS = [
  ['browser.shell.checkDefaultBrowser', false],
  ['browser.aboutwelcome.enabled', false],
  ['trailhead.firstrun.didSeeAboutWelcome', true],
  ['datareporting.policy.dataSubmissionPolicyBypassNotification', true],
  ['toolkit.telemetry.reportingpolicy.firstRun', false],
  ['browser.startup.homepage_override.mstone', 'ignore'],
  ['browser.sessionstore.resume_from_crash', false],
  ['browser.tabs.warnOnClose', false],
  ['remote.active-protocols', 1],
].map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n');

const firefox = {
  args({ profile, port, headless, url }) {
    writeFileSync(join(profile, 'user.js'), `${FIREFOX_PREFS}\n`);
    return ['-profile', profile, '-no-remote', '-new-instance', ...(process.platform === 'win32' ? ['-wait-for-browser'] : []),
      '--remote-debugging-port', String(port),
      ...(headless ? ['-headless'] : ['-width', '520', '-height', '800']), url];
  },
  async connect(port, url, failed) {
    const conn = await retry(() => rpc(`ws://127.0.0.1:${port}/session`), 30_000, failed);
    try {
      await conn.send('session.new', { capabilities: {} });
      const { contexts } = await conn.send('browsingContext.getTree', {});
      const top = contexts?.[0];
      if (top && !top.url.startsWith(ORIGIN) && top.url.startsWith('about:')) {
        await conn.send('browsingContext.navigate', { context: top.context, url, wait: 'none' });
      }
      return conn;
    } catch (e) {
      conn.close();
      throw e;
    }
  },
  isOpen: async conn => (await conn.send('browsingContext.getTree', {})).contexts.length > 0,
  cookies: async conn => (await conn.send('storage.getCookies', {})).cookies.map(c => ({ ...c, value: c.value?.value ?? '' })),
  quit: conn => conn.send('browser.close', {}),
};

// minimal JSON-RPC over WebSocket; fits both CDP and BiDi replies
function rpc(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    let seq = 0;
    const connected = setTimeout(() => {
      reject(new Error('browser connection timed out'));
      ws.close();
    }, 4000);
    ws.onerror = () => {
      clearTimeout(connected);
      reject(new Error('connection refused'));
    };
    ws.onclose = () => {
      clearTimeout(connected);
      reject(new Error('browser closed'));
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('browser closed'));
      }
      pending.clear();
    };
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(m.message ?? m.error.message ?? String(m.error)));
      else p.resolve(m.result);
    };
    ws.onopen = () => {
      clearTimeout(connected);
      resolve({
        send: (method, params = {}) => new Promise((res, rej) => {
          if (ws.readyState !== WebSocket.OPEN) return rej(new Error('browser closed'));
          const id = ++seq;
          const timer = setTimeout(() => {
            pending.delete(id);
            rej(new Error('login browser stopped responding'));
          }, 5000);
          pending.set(id, { resolve: res, reject: rej, timer });
          ws.send(JSON.stringify({ id, method, params }));
        }),
        close: () => ws.close(),
      });
    };
  });
}

async function retry(fn, ms, failed) {
  const end = Date.now() + ms;
  for (;;) {
    const error = failed();
    if (error) throw error;
    try {
      return await fn();
    } catch (e) {
      if (Date.now() > end) throw e;
    }
    await sleep(250);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer().on('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function settleWithin(promise, ms) {
  let timer;
  try {
    await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}
