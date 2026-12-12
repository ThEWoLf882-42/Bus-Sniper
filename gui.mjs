#!/usr/bin/env node
// gui.mjs - point-and-click version of bus.mjs. Serves a local page on
// 127.0.0.1 and opens it in your browser; the booking itself runs here in
// Node so it stays precise even if the browser tab is in the background.

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as bus from './core.mjs';
import { relogin, canLogin, findBrowser, openInBrowser } from './login.mjs';
import { lockScreen } from './screen-lock.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKEN = randomBytes(16).toString('hex');
const PORT = Number(process.env.BUS_GUI_PORT ?? 13370);

bus.useCookieFile(join(HERE, 'cookie.txt'));

let user = null, authError = null, latest = null, items = [];
let job = null;
let savingCookie = false, cancellingTicket = false;
let lastCancellation = null;
let rosterAvatars = null;
let loginTask = null, loginText = null, autoLogin = true;
let ready = false; // first login check done
let initialLoad;
let refreshVersion = 0;

async function refresh({ waitForTicket = true } = {}) {
  const version = ++refreshVersion;
  try {
    bus.reloadCookie();
    const authenticated = await bus.whoami();
    if (version !== refreshVersion) return;
    if (user?.login !== authenticated.login) {
      latest = null;
      items = [];
      rosterAvatars = null;
    }
    user = authenticated;
    authError = null;
    autoLogin = true; // next time it expires, log in again by itself
  } catch (e) {
    if (version !== refreshVersion) return;
    user = null;
    latest = null;
    items = [];
    rosterAvatars = null;
    if (e instanceof bus.AccessError && job?.running) job.controller.abort(e);
    authError = e instanceof bus.BusError || e instanceof bus.AccessError ? e.message : `Can't reach the bus site (${e.cause?.code ?? e.message})`;
    // logged out (no cookie or it expired): bring up the login once, not in a loop
    if (e instanceof bus.BusError && autoLogin && !job?.running && !savingCookie && !cancellingTicket && canLogin()) {
      autoLogin = false;
      startLogin().catch(() => {});
    }
    return;
  }
  const login = user.login;
  const departures = bus.loadItems().then(value => {
    if (version === refreshVersion && user?.login === login) items = value;
  }, error => {
    if (version === refreshVersion) throw error;
  });
  const ticket = bus.latestTicket().then(value => {
    if (version === refreshVersion && user?.login === login) latest = value;
  }, () => {});
  await (waitForTicket ? Promise.all([departures, ticket]) : departures);
}

// One login at a time; a booking job that needs one joins the running one.
function startLogin({ deadline } = {}) {
  loginTask ??= (async () => {
    try {
      const cookie = await relogin({ deadline, log: m => (loginText = m) });
      await bus.saveCookie(cookie);
      loginText = null;
      // The booking engine verifies the renewed account before continuing.
      // Its completion handler refreshes the GUI, including the ticket.
      if (!job?.running) await refresh();
    } catch (e) {
      loginText = `Login failed: ${e.message}`;
      throw e;
    } finally {
      loginTask = null;
    }
  })();
  return loginTask;
}

const view = it => {
  const r = it.route;
  const open = bus.isOpen(r, it.dep);
  return {
    id: r.id,
    bus: r.bus?.name ?? 'bus',
    name: r.name ?? '?',
    time: r.departure_time ? String(r.departure_time).slice(0, 5) : '',
    open,
    opensAt: open ? null : bus.nextOpening(r),
    taken: bus.takenSeats(it.dep),
    capacity: r.bus?.capacity ?? null,
  };
};

function visibleTicket() {
  if (!user) return null;
  const cancelled = lastCancellation?.login === user.login ? lastCancellation.ticket : null;
  return cancelled && (!latest || latest.id === cancelled.id) ? cancelled : latest;
}

const avatarKey = url => url ? createHash('sha256').update(url).digest('base64url') : null;

function ticketView() {
  const ticket = visibleTicket();
  if (!Number.isSafeInteger(ticket?.id)) return null;
  const departureId = ticket.departure?.id;
  const item = items.find(it => it.dep?.id === departureId);
  const route = item?.route ?? ticket.departure?.route;
  const dep = item?.dep ?? ticket.departure;
  const status = bus.ticketStatus(ticket);
  const active = bus.ticketIsActive(ticket);
  return {
    id: ticket.id,
    departureId,
    status,
    active,
    holder: typeof ticket.user?.full_name === 'string' ? ticket.user.full_name : user.login,
    avatar: avatarKey(bus.profileAvatar(ticket.user?.avatar)),
    position: Number.isSafeInteger(ticket.position) ? ticket.position : null,
    departureAt: Date.parse(ticket.departure?.departure_time) || null,
    route: route?.name ?? null,
    bus: route?.bus?.name ?? null,
    stop: ticket.parada?.name ?? null,
    canViewRoster: active && Number.isSafeInteger(departureId),
    canCancel: active && bus.ticketCanCancel(ticket, dep),
  };
}

const ticketActionsLocked = () => !!(job?.running || savingCookie || cancellingTicket || loginTask);

const state = () => ({
  ready,
  user: user && { login: user.login },
  authError,
  expires: user && Number.isFinite(bus.sessionExpiry()) ? bus.sessionExpiry() : null,
  login: { busy: !!loginTask, text: loginText, browser: canLogin() ? findBrowser().name : null },
  ticket: ticketView(),
  ticketActionsLocked: ticketActionsLocked(),
  items: items.map(view),
  serverNow: bus.serverNow(),
  tz: new Date().getTimezoneOffset(), // so the page shows the same times as the console
  clock: bus.clockInfo(),
  job: job && { ...job, controller: undefined },
});

function startJob(ids, { dryRun, lockOnFinish }) {
  if (!Array.isArray(ids) || !ids.length) throw new bus.BusError('Pick at least one bus.');
  const selected = [...new Set(ids)].map(id => items.find(it => it.route.id === id));
  if (selected.some(it => !it || (!bus.isOpen(it.route, it.dep) && bus.nextOpening(it.route) === null))) {
    throw new bus.BusError('A selected bus is no longer available. Refresh and review your plan.');
  }
  const routes = selected.map(it => it.route);
  const departures = new Map(selected.map(({ route, dep }) => [route.id, dep]));
  const armedAt = bus.serverNow();
  const controller = new AbortController();
  job = {
    id: Date.now(), login: user.login, dryRun, lockScreen: lockOnFinish && !dryRun,
    running: true, phase: 'starting', current: null, opensAt: null, log: [], result: null,
    targets: routes.map(r => ({ id: r.id, label: bus.label(r) })),
    controller,
  };
  const j = job;
  const log = text => {
    j.log.push({ t: bus.serverNow(), text });
    if (j.log.length > 400) j.log.shift();
  };
  const release = bus.keepAwake();
  (async () => {
    try {
      const r = await bus.runPlan(routes, {
        login: j.login,
        armedAt,
        departures,
        dryRun,
        signal: controller.signal,
        log,
        onPhase: (phase, opensAt, route) => Object.assign(j, { phase, opensAt, current: route.id }),
        relogin: canLogin() ? deadline => startLogin({ deadline }) : undefined,
      });
      j.departureId = r?.dep?.id ?? null;
      j.result = { ok: !!r?.ok, already: !!r?.already, dry: !!r?.dry, text: bus.describeResult(r) };
      const waitlisted = r?.ticket && bus.ticketStatus(r.ticket) === 'waiting';
      j.phase = r?.unconfirmed ? 'unconfirmed' : r?.stopped ? 'stopped' : r?.dry ? 'dry' : waitlisted ? 'waitlisted' : r?.ok ? 'booked' : r?.already ? 'already' : 'failed';
    } catch (e) {
      const stopped = controller.signal.aborted && !(controller.signal.reason instanceof bus.AccessError);
      j.result = { ok: false, text: stopped ? 'Stopped.' : `Error: ${e.message}` };
      j.phase = stopped ? 'stopped' : 'failed';
    } finally {
      release();
      log(j.result.text);
      j.running = false;
      if (j.lockScreen && !controller.signal.aborted && j.phase !== 'stopped') {
        lockScreen().then(
          method => log(method ? `Screen lock requested via ${method}.` : 'Screen lock requested.'),
          error => log(`Could not lock the screen: ${error.message}`),
        );
      }
      refresh().catch(() => {});
    }
  })();
}

// ---------- http ----------

const HTML = readFileSync(join(HERE, 'gui.html'), 'utf8');

const server = http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  // only answer our own page: right Host (blocks DNS rebinding) and, for the
  // API, the secret token (blocks other websites poking at localhost)
  const port = server.address().port;
  if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return send(403, { error: 'bad host' });
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/') return send(200, HTML, 'text/html; charset=utf-8');
  if (!url.pathname.startsWith('/api/')) return send(404, { error: 'not found' });
  if (req.headers['x-token'] !== TOKEN) return send(403, { error: 'bad token - use the link printed in the console' });

  try {
    const body = req.method === 'POST' ? await readJson(req) : {};
    switch (`${req.method} ${url.pathname}`) {
      case 'GET /api/state':
        if (!ready) await initialLoad;
        return send(200, state());
      case 'POST /api/refresh':
        await refresh();
        return send(200, state());
      case 'POST /api/login':
        if (job?.running || savingCookie || cancellingTicket) return send(409, { error: 'Wait for the current action to finish before changing the login.' });
        if (!canLogin()) return send(400, { error: 'The login window needs Node 22+ and a supported browser such as Chrome, Brave or Firefox. You can also paste a cookie.' });
        startLogin().catch(() => {});
        return send(200, state());
      case 'POST /api/cookie':
        if (ticketActionsLocked()) return send(409, { error: 'Wait for the current action to finish before changing the login.' });
        savingCookie = true;
        try {
          await bus.saveCookie(body.cookie);
          await refresh();
          if (authError) return send(400, { error: authError });
          return send(200, state());
        } finally {
          savingCookie = false;
        }
      case 'POST /api/start':
        if (job?.running) return send(409, { error: 'A plan is already starting or running.' });
        if (loginTask || savingCookie || cancellingTicket) return send(409, { error: 'Wait for the current action to finish before arming.' });
        if (!user) return send(400, { error: authError ?? 'Not logged in.' });
        // Use the displayed plan. The engine checks the current account and
        // exact departure before it tries to book it.
        bus.checkAccessConfiguration();
        bus.reloadCookie();
        startJob(body.ids, { dryRun: !!body.dryRun, lockOnFinish: body.lockScreen === true });
        return send(200, state());
      case 'POST /api/stop':
        if (job?.running) {
          job.controller.abort();
          job.phase = 'stopping';
        }
        return send(200, state());
      case 'GET /api/ticket/roster': {
        if (!user) return send(401, { error: 'Log in to see the passenger list.' });
        const id = url.searchParams.get('id');
        const login = user.login;
        const entries = await bus.loadTicketRoster(id, login);
        if (user?.login !== login || String(visibleTicket()?.id) !== id) {
          return send(409, { error: 'Your ticket changed. Open the passenger list again.' });
        }
        const photos = new Map();
        const list = entries.map(entry => {
          const key = avatarKey(entry.avatar);
          if (key) photos.set(key, entry.avatar);
          return { ...entry, avatar: key };
        });
        rosterAvatars = { login, id, photos };
        return send(200, { entries: list });
      }
      case 'GET /api/ticket/avatar': {
        const login = user?.login;
        const ticket = visibleTicket();
        const key = url.searchParams.get('key');
        if (!login || !ticket || !key) return send(204, '');

        const own = bus.profileAvatar(ticket.user?.avatar);
        let imageUrl = key === avatarKey(own) ? own : null;
        if (!imageUrl && rosterAvatars?.login === login && rosterAvatars.id === String(ticket.id) && bus.ticketIsActive(ticket)) {
          imageUrl = rosterAvatars.photos.get(key);
        }
        if (!imageUrl) return send(204, '');
        const image = await bus.loadProfileAvatar(imageUrl, login);
        if (!image || login !== user?.login || ticket.id !== visibleTicket()?.id) return send(204, '');
        res.setHeader('x-content-type-options', 'nosniff');
        return send(200, image.content, image.type);
      }
      case 'POST /api/ticket/cancel': {
        if (!user) return send(401, { error: 'Log in to cancel your ticket.' });
        if (ticketActionsLocked()) return send(409, { error: 'Wait for the current action to finish before cancelling.' });
        const current = ticketView();
        if (!current?.canCancel || String(current.id) !== String(body.id)) {
          return send(409, { error: 'This ticket changed or can no longer be cancelled. Refresh your ticket.' });
        }
        const login = user.login;
        cancellingTicket = true;
        try {
          let ticket, failure;
          try {
            ticket = await bus.cancelTicket(body.id, login);
          } catch (e) {
            failure = e;
          }
          await refresh().catch(() => {});
          if (!ticket) {
            if (user?.login !== login || latest?.id !== current.id || !/^cancell?ed$/.test(bus.ticketStatus(latest))) throw failure;
            ticket = latest;
          }
          // A successful mutation remains confirmed if refresh returned an old
          // or empty snapshot of the same ticket.
          lastCancellation = { ticket, login };
          if (job && (job.phase === 'booked' || job.phase === 'waitlisted') && job.login === login && job.departureId === ticket.departure.id) {
            job.phase = 'cancelled';
            job.result = { ok: false, text: `Ticket #${ticket.id} cancelled.` };
          }
        } finally {
          cancellingTicket = false;
        }
        return send(200, state());
      }
      default:
        return send(404, { error: 'not found' });
    }
  } catch (e) {
    return send(e instanceof bus.AccessError ? 403 : e instanceof bus.BusError ? 400 : 500, { error: e.message });
  }
});

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => {
      data += c;
      if (data.length > 1e6) { reject(new bus.BusError('Too big.')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new bus.BusError('Bad JSON.')); }
    });
  });
}

server.on('error', e => {
  if (e.code === 'EADDRINUSE' && server.listening === false && PORT !== 0) server.listen(0, '127.0.0.1');
  else throw e;
});
server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/?t=${TOKEN}`;
  console.log(`Bus GUI running at ${url}`);
  console.log('Keep this window open - closing it stops the booking.');
  const b = findBrowser();
  if (b) console.log(`Browser: ${b.name}${b.open ? ' (already open)' : b.note ? ` (${b.note})` : ''}`);
  else console.log('No supported browser found. Open the link above in Chrome, Brave or Firefox.');
  // page first, so a login window that pops up next has the page explaining it
  if (!process.env.BUS_GUI_NO_OPEN) openInBrowser(url);
  initialLoad = refresh({ waitForTicket: false })
    .catch(e => { authError = e.message; })
    .finally(() => { ready = true; });
});

// keep the list fresh while idle (opening times roll over, seats fill up)
setInterval(() => { if (!job?.running && !cancellingTicket) refresh().catch(() => {}); }, 60_000);
