// Booking engine shared by bus.mjs (terminal) and gui.mjs (browser UI).
// No dependencies, Node 18+.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { AccessError, assertAllowedLogin, checkAccessConfiguration, normalizeLogin } from './access.mjs';
export { AccessError, checkAccessConfiguration } from './access.mjs';

export const ORIGIN = process.env.BUS_ORIGIN ?? 'https://bus-med.1337.ma';
const API = `${ORIGIN}/api`;
const MAX_INFLIGHT = 4;    // parallel requests during the rush
const BURST_GAP = 2;       // ms between requests right around the opening...
const BURST_BEFORE = 20;   // ...starting this long (+ one-way latency) before it
const BURST_AFTER = 300;   // ...until this long after it
const BURST_INFLIGHT = 8;
const TIMER_LEAD = process.platform === 'win32' ? 16 : 0; // allow for the coarse Windows timer
const PREP_LEAD = 75_000;  // re-check login + sync clock this long before opening
const BOOKING_READ_TIMEOUT = 2500;
const RECOVERY_INTERVAL = 100;
const RECOVERY_LOOKUP_LEAD = 250; // give a pre-opening read time to finish
const AMBIGUOUS_WRITE_PAUSE = 750;
const CLOCK_SYNC_LEAD = 3000;
const RATE_LIMIT_DELAY = 30_000;
const UNKNOWN_DEPARTURE_WINDOW = 30 * 60_000;
export const DEFAULTS = { early: null, interval: 20, duration: 15, dryRun: false };

export class BusError extends Error {}
class SiteUnavailable extends Error {
  constructor(message, { cause, retryAfter = 0, startedAt } = {}) {
    super(message, { cause });
    this.retryAfter = retryAfter;
    this.readStartedAt = startedAt;
  }
}

let cookieFile = null;
let COOKIE = '';
let verifiedSession = null;
const IDENTITY_MAX_AGE = 60_000;
const PREP_IDENTITY_MAX_AGE = 2500; // reuse a site login check made in the last 2.5s
let clockOffset = 0; // server clock minus local clock, ms
let oneWay = 50;     // estimated one-way latency, ms
let hasClockEstimate = false;
export const serverNow = () => Date.now() + clockOffset;
const monotonicNow = () => performance.now();
export const clockInfo = () => ({ offset: Math.round(clockOffset), ping: Math.round(oneWay * 2) });

// ---------- session ----------

export function useCookieFile(path) { cookieFile = path; }

export function reloadCookie() {
  let raw = process.env.BUS_COOKIE;
  if (!raw) {
    if (!cookieFile || !existsSync(cookieFile)) throw new BusError(`No cookie yet - put it in ${cookieFile}.`);
    raw = readFileSync(cookieFile, 'utf8');
  }
  setCookie(parseCookie(raw));
}

// Stores only the cookies for this site, never the rest of a JSON export.
export async function saveCookie(raw) {
  const cookie = parseCookie(raw);
  const r = await authenticate(cookie);
  requireAuthenticated(r);
  writeFileSync(cookieFile, `${cookie}\n`, { mode: 0o600 });
  setCookie(cookie);
  verifiedSession = { cookie, response: r, at: Date.now() };
}

function setCookie(cookie) {
  if (COOKIE !== cookie) verifiedSession = null;
  COOKIE = cookie;
}

function parseCookie(raw) {
  raw = String(raw ?? '').trim();
  // JSON export from a cookie extension: keep only cookies for this site
  if (raw.startsWith('[') || raw.startsWith('{')) {
    let list;
    try { list = JSON.parse(raw); } catch { throw new BusError('That looks like JSON but does not parse.'); }
    list = Array.isArray(list) ? list : list.cookies ?? [];
    const host = new URL(ORIGIN).hostname;
    const mine = list.filter(c => {
      const d = String(c?.domain ?? '').replace(/^\./, '');
      return c?.name && d && (host === d || host.endsWith(`.${d}`));
    });
    if (!mine.length) {
      const seen = [...new Set(list.map(c => c?.domain))].join(', ');
      throw new BusError(`No cookies for ${host} in there (it has: ${seen}). Export them from a ${host} tab.`);
    }
    return mine.map(c => `${c.name}=${c.value}`).join('; ');
  }
  const c = raw.replace(/^cookie:\s*/i, '').replace(/[\r\n]+/g, '').trim();
  if (!c) throw new BusError('Cookie is empty.');
  if (c.length > 6000) throw new BusError(`Cookie is ${c.length} chars - that's not just the bus site's cookie.`);
  return c;
}

export async function checkCookie(cookie) {
  try { return (await authenticate(cookie)).ok; }
  catch (e) { if (e instanceof AccessError) throw e; return false; }
}

// earliest "exp" of any JWT in the cookie, or Infinity
export function sessionExpiry() {
  let exp = Infinity;
  for (const part of COOKIE.split(';')) {
    const seg = part.slice(part.indexOf('=') + 1).trim().split('.');
    if (seg.length !== 3) continue;
    try {
      const p = JSON.parse(Buffer.from(seg[1], 'base64url').toString());
      if (p.exp) exp = Math.min(exp, p.exp * 1000);
    } catch {}
  }
  return exp;
}

export async function whoami() {
  const r = await api('GET', '/auth/isAuth');
  requireAuthenticated(r);
  const date = Date.parse(r.date);
  if (!hasClockEstimate && Number.isFinite(date)) {
    setClockEstimate(date - r.t1, date + 999 - r.t0, r.t1 - r.t0);
  }
  return r.data;
}

function requireAuthenticated(r) {
  checkReadAvailability(r, 'Login check');
  if (r.status === 401) throw new BusError('Not logged in: the cookie is missing or expired.');
  if (!r.ok) throw new BusError(`Login check failed: ${r.status} ${msgOf(r)}`);
}

export const latestTicket = () => api('GET', '/tickets/latest').then(r => (r.ok ? r.data : null), e => {
  if (e instanceof AccessError) throw e;
  return null;
});

export const ticketStatus = ticket => ticket.cancelled === true ? 'cancelled' : String(ticket.status ?? '').toLowerCase();

// 42 CDN avatars are served through the bus site's authenticated image endpoint.
export function profileAvatar(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.origin === 'https://cdn.intra.42.fr' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export async function loadProfileAvatar(value, login) {
  const avatar = profileAvatar(value);
  if (!avatar) return null;
  const cookie = COOKIE;
  requirePlanLogin(await authorizedUser(cookie), login);

  const endpoint = new URL(`${API}/avatars`);
  endpoint.searchParams.set('url', avatar);
  const maxSize = 2 * 1024 * 1024;
  try {
    const response = await fetch(endpoint, {
      headers: { cookie, accept: 'image/*' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!response.ok || !/^image\/(?:jpeg|png|webp|gif|avif)$/.test(type ?? '') || Number(response.headers.get('content-length')) > maxSize) {
      await response.body?.cancel();
      return null;
    }
    if (!response.body) return null;
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxSize) return null;
      chunks.push(chunk);
    }
    return size ? { type, content: Buffer.concat(chunks, size) } : null;
  } catch {
    return null;
  }
}

export function ticketIsActive(ticket) {
  return ['booked', 'waiting'].includes(ticketStatus(ticket)) && Date.parse(ticket.departure?.departure_time) > serverNow();
}

export function ticketCanCancel(ticket, departure = ticket.departure) {
  return ticketIsActive(ticket) && (ticketStatus(ticket) === 'waiting' || departure?.locked === false);
}

// Resolve every action through the authenticated account's own current ticket.
// The client's ID only guards against acting on a different ticket than shown.
async function ticketForAction(id, login) {
  const cookie = COOKIE;
  const auth = await authenticate(cookie);
  requireAuthenticated(auth);
  requirePlanLogin(auth.data, login);
  const r = await request('GET', '/tickets/latest', undefined, cookie);
  if (siteUnavailable(r)) throw new BusError('Could not verify your ticket. Try refreshing again.');
  if (![204, 404].includes(r.status) && !r.ok) throw new BusError(`Could not verify your ticket (HTTP ${r.status}).`);
  const ticket = r.data;
  if (!r.ok || !Number.isSafeInteger(ticket?.id) || String(ticket.id) !== String(id) || !ticketIsActive(ticket)) {
    throw new BusError('This ticket is no longer active for your account. Refresh your ticket.');
  }
  if (!Number.isSafeInteger(ticket.departure?.id)) throw new BusError('The ticket has no valid departure. Refresh your ticket.');
  return { cookie, ticket };
}

export async function loadTicketRoster(id, login) {
  const { cookie, ticket } = await ticketForAction(id, login);
  const r = await request('GET', `/tickets/booked/departure/${ticket.departure.id}`, undefined, cookie);
  if (!r.ok || siteUnavailable(r)) throw new BusError('Could not load the passenger list. Try refreshing the list.');
  const entries = Array.isArray(r.data) ? r.data : r.data?.data;
  if (!Array.isArray(entries)) throw new BusError('The bus site did not return a passenger list.');
  return entries.filter(entry => entry && ['booked', 'waiting'].includes(ticketStatus(entry))).map(entry => ({
    name: typeof entry.user?.full_name === 'string' ? entry.user.full_name : 'Passenger',
    avatar: profileAvatar(entry.user?.avatar),
    position: Number.isSafeInteger(entry.position) ? entry.position : null,
    status: ticketStatus(entry),
    isYou: entry.id === ticket.id,
  })).sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity));
}

export async function cancelTicket(id, login) {
  const { cookie, ticket } = await ticketForAction(id, login);
  const departures = await request('GET', '/departure/current', undefined, cookie);
  if (!departures.ok || siteUnavailable(departures)) throw new BusError('Could not check whether cancellation is open. Refresh your ticket.');
  const departure = openDeps(departures).find(dep => dep.id === ticket.departure.id);
  if (!departure || !ticketCanCancel(ticket, departure)) throw new BusError('Cancellation is closed for this departure.');
  const uncertain = 'Cancellation could not be confirmed. Refresh your ticket before trying again.';
  let r;
  try {
    r = await request('PATCH', `/tickets/${ticket.id}/cancel`, undefined, cookie);
  } catch (e) {
    if (!(e instanceof SiteUnavailable)) throw e;
    throw new BusError(uncertain);
  }
  if (siteUnavailable(r)) throw new BusError(uncertain);
  if (!r.ok) throw new BusError(msgOf(r) || `Cancellation failed (HTTP ${r.status}).`);
  return { ...ticket, cancelled: true, status: 'cancelled' };
}

// ---------- data ----------

const liveDepartures = new WeakMap();
const INITIAL_LOOKUP_MAX_AGE = 250;

// Upcoming routes merged with currently listed departures, soonest first.
export async function loadItems() {
  const cookie = COOKIE;
  const [up, cur] = await Promise.all([api('GET', '/departure/upcoming'), api('GET', '/departure/current')]);
  if (!up.ok) throw new BusError(`Could not load upcoming departures: ${up.status} ${msgOf(up)}`);
  const byRoute = new Map();
  for (const route of asArray(up.data)) byRoute.set(route.id, { route, dep: null });
  for (const dep of openDeps(cur)) {
    const id = dep.route?.id ?? dep.route_id;
    if (dep.id != null) liveDepartures.set(dep, { cookie, routeId: id, id: dep.id, departureTime: dep.departure_time, at: cur.t1 });
    const item = byRoute.get(id) ?? { route: dep.route ?? { id, name: `departure ${dep.id}` }, dep: null };
    item.dep = dep;
    byRoute.set(id, item);
  }
  // soonest first; same opening time: BUS 01, BUS 02, BUS 03...
  const busName = it => String(it.route.bus?.name ?? '');
  return [...byRoute.values()].sort((a, b) =>
    (opensKey(a) - opensKey(b)) ||
    busName(a).localeCompare(busName(b), undefined, { numeric: true }) ||
    String(a.route.name).localeCompare(String(b.route.name)));
}

// same count as the site's seat map: cancelled tickets don't take a seat
export const takenSeats = dep => dep?.tickets?.filter(t => !t.status || /^booked$/i.test(t.status)).length ?? null;

export const opensKey = it => isOpen(it.route, it.dep) ? 0 : nextOpening(it.route) ?? Infinity;

async function findDeparture(route, { id, login, cookie = COOKIE, signal, initialDep } = {}) {
  const user = await authorizedUser(cookie, signal, BOOKING_READ_TIMEOUT);
  if (login != null) requirePlanLogin(user, login);
  // Selecting an item immediately after loading it can use that same authenticated read.
  // Only the original object carries provenance. Recheck freshness after any login wait.
  const seen = liveDepartures.get(initialDep);
  if (seen && seen.cookie === cookie && seen.routeId === route.id && seen.id === id && id != null &&
      initialDep.departure_time === seen.departureTime && (!seen.departureTime || Date.parse(seen.departureTime) > serverNow())) {
    const age = Date.now() - seen.at;
    if (age >= 0 && age <= INITIAL_LOOKUP_MAX_AGE) return initialDep;
  }
  const r = await request('GET', '/departure/current', undefined, cookie, signal, BOOKING_READ_TIMEOUT);
  checkReadAvailability(r, 'Departure lookup');
  if (!r.ok) throw new BusError(`Could not check departures (HTTP ${r.status}).`);
  return openDeps(r).find(d => (d.route?.id ?? d.route_id) === route.id && (id == null || d.id === id)) ?? null;
}

// departures that are listed and haven't left yet
const openDeps = r => r?.ok ? asArray(r.data).filter(d => !d.departure_time || Date.parse(d.departure_time) > serverNow()) : [];
const asArray = x => Array.isArray(x) ? x : Array.isArray(x?.data) ? x.data : [];

// A listed departure counts as bookable unless its route opens within 30 min
// (then it was listed early and we still wait for the opening time).
export function isOpen(route, dep, now = serverNow()) {
  if (!dep) return false;
  const next = nextOpening(route, now);
  return next === null || next - now >= 30 * 60e3;
}

// available_time is "HH:MM[:SS]" in UTC, same as the site's countdown
export function nextOpening(route, now = serverNow()) {
  return nextTimeOfDay(route.available_time, now);
}

function nextTimeOfDay(time, now) {
  const parts = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(time ?? '');
  if (!parts) return null;
  const [, hour, minute, second = '0'] = parts;
  const h = Number(hour), m = Number(minute), s = Number(second);
  if (h > 23 || m > 59 || s > 59) return null;
  const t = new Date(now);
  t.setUTCHours(h, m, s, 0);
  if (t.getTime() <= now) t.setUTCDate(t.getUTCDate() + 1);
  return t.getTime();
}

export const label = r => `${r.bus?.name ?? 'bus'} -> ${r.name ?? '?'}${r.departure_time ? ` @ ${hhmm(r.departure_time)}` : ''}`;

// ---------- booking ----------

// Try routes in priority order; the next one only if the previous failed.
// opts: login, armedAt, departures (Map by route ID), early, interval, duration,
//       dryRun, signal, log(text), tick(opensAt),
//       onPhase(phase, opensAt, route), relogin(deadline) -> renews the cookie
export async function runPlan(routes, opts) {
  const o = { ...DEFAULTS, log: () => {}, armedAt: serverNow(), ...opts };
  o.signal?.throwIfAborted();
  if (o.login == null) o.login = (await authorizedUser(COOKIE, o.signal)).login;
  let r;
  for (const route of routes) {
    r = await grab(route, o);
    if (r.ok || r.already) return r;
    if (r.fatal) return r;
    o.log(`[${label(route)}] failed: ${r.reason}`);
  }
  return r;
}

async function grab(route, o) {
  const dep = o.departures?.get(route.id) ?? null;
  const scheduled = isOpen(route, dep, o.armedAt) ? null : nextOpening(route, o.armedAt);
  const trip = { dep, scheduled, retryFrom: scheduled ?? o.armedAt };
  let result;
  try {
    result = await attemptRoute(route, trip, o);
  } catch (e) {
    if (!(e instanceof SiteUnavailable)) throw e;
    result = readOutage(e);
  }
  return result.outage ? recoverBooking(route, trip, result, o) : result;
}

async function attemptRoute(route, trip, o) {
  const name = label(route);
  const { signal, log } = o;
  const tick = o.tick ?? (() => {});
  const phase = (p, t) => o.onPhase?.(p, t, route);
  signal?.throwIfAborted();
  const lookup = initialDep => findDeparture(route, { id: trip.dep?.id, login: o.login, signal, initialDep });
  let dep = await lookup(trip.dep);
  signal?.throwIfAborted();
  if (dep) trip.dep = dep;
  if (dep && (trip.scheduled === null || trip.scheduled <= serverNow() || (!o.departures?.has(route.id) && isOpen(route, dep)))) {
    trip.scheduled = null;
    trip.retryFrom = serverNow();
    markDepartureReady(trip);
    log(`[${name}] booking is open - firing now`);
    phase('firing', trip.retryFrom);
    return rush(route, trip, o);
  }
  const opensAt = trip.scheduled;
  if (opensAt === null) {
    if (trip.dep && serverNow() < recoveryDeadline(route, trip)) return { outage: true };
    return { ok: false, reason: 'not open and has no valid opening time' };
  }
  phase('waiting', opensAt);
  log(`[${name}] booking opens at ${clock(opensAt)}`);
  if (sessionExpiry() < opensAt) log(`WARNING: your login expires at ${clock(sessionExpiry())}, before booking opens - refresh the cookie before then.`);
  await waitUntil(opensAt - PREP_LEAD, signal, () => tick(opensAt));

  // ~75s before: reload cookie, check login (renew it if needed), measure clock offset + ping precisely
  phase('preparing', opensAt);
  try { reloadCookie(); } catch {}
  let me = await sessionResponse(COOKIE, signal, BOOKING_READ_TIMEOUT, PREP_IDENTITY_MAX_AGE);
  signal?.throwIfAborted();
  if ((me.status === 401 || sessionExpiry() < opensAt + o.duration * 1000) && o.relogin) {
    log('login expired or about to - renewing it');
    try {
      const beforeRenewal = verifiedSession;
      await o.relogin(opensAt - 10_000);
      // saveCookie verifies the new session with the site before returning.
      // A custom renewal that did not verify it still needs a live check.
      const maxAge = verifiedSession === beforeRenewal ? 0 : PREP_IDENTITY_MAX_AGE;
      me = await sessionResponse(COOKIE, signal, BOOKING_READ_TIMEOUT, maxAge);
      if (me.ok) log('login renewed');
    } catch (e) {
      if (e instanceof AccessError || e instanceof SiteUnavailable) throw e;
      log(`could not renew login: ${e.message}`);
    }
  }
  requireAuthenticated(me);
  requirePlanLogin(me.data, o.login);
  const syncUntil = opensAt - CLOCK_SYNC_LEAD;
  if (serverNow() < syncUntil) log(await syncClock(30, signal, syncUntil));

  const early = o.early ?? Math.round(oneWay + 120);
  const lookupAt = opensAt - early;
  // the departure might be listed before booking opens; look for it while waiting
  while (lookupAt - serverNow() > BOOKING_READ_TIMEOUT) {
    dep ??= await lookup();
    if (dep) trip.dep = dep;
    await waitUntil(Math.min(serverNow() + 2000, lookupAt - BOOKING_READ_TIMEOUT), signal, () => tick(opensAt));
  }
  // Warm one connection and verify the account close to opening. A slow
  // warmup has its own deadline so it cannot block the booking window.
  if (lookupAt - serverNow() >= 1000) {
    await sleepUntil(lookupAt - 1500, signal);
    const warmupTimeout = Math.min(1000, Math.floor(lookupAt - serverNow()) - 100);
    if (warmupTimeout >= 250) {
      const warmup = await sessionResponse(COOKIE, signal, warmupTimeout, PREP_IDENTITY_MAX_AGE);
      requireAuthenticated(warmup);
      requirePlanLogin(warmup.data, o.login);
    }
  }
  await sleepUntil(lookupAt, signal);
  signal?.throwIfAborted();
  // The armed snapshot identifies the trip, but only a live lookup can make
  // it eligible for a booking request.
  trip.published = !!dep;
  if (dep) markDepartureReady(trip);
  phase('firing', opensAt);
  log(`Ready for booking at ${clock(opensAt)}${dep ? ` (departure #${dep.id})` : '; waiting for the departure to appear'}.`);
  return rush(route, trip, o);
}

// Fire booking requests (or, until the departure shows up, lookups) until one
// sticks. The site creates the departure 30-75ms after the hour, so right
// around the opening they go out every BURST_GAP ms from a tight loop (Windows
// timers are ~15ms coarse); before and after that burst, every o.interval ms.
function rush(route, trip, o) {
  const opensAt = trip.retryFrom;
  return new Promise(resolve => {
    let published = trip.published ?? !!trip.dep;
    const lookupController = new AbortController();
    const lookupSignal = o.signal ? AbortSignal.any([o.signal, lookupController.signal]) : lookupController.signal;
    let inflight = 0, shots = 0, lastMsg = '', finished = false, next = 0;
    let booking = false; // one booking request at a time: never risk two seats
    let wakeTimer, wakeImmediate;
    const deadline = Math.max(opensAt, serverNow()) + o.duration * 1000;
    const burstFrom = opensAt - oneWay - BURST_BEFORE, burstTo = opensAt + BURST_AFTER;
    const clearWake = () => {
      clearTimeout(wakeTimer);
      clearImmediate(wakeImmediate);
    };
    const wake = () => {
      clearWake();
      loop();
    };
    const scheduleWake = delay => {
      if (delay > 0) wakeTimer = setTimeout(wake, delay);
      else wakeImmediate = setImmediate(wake);
    };
    const finish = r => {
      if (finished) return;
      finished = true;
      clearWake();
      o.signal?.removeEventListener('abort', wake);
      lookupController.abort();
      resolve({ ...r, shots });
    };
    const say = (ms, m) => { if (m !== lastMsg) { lastMsg = m; o.log(`${rel(ms)}  ${m}`); } };
    const onErr = e => {
      if (e instanceof SiteUnavailable) finish(readOutage(e));
      else if (!o.signal?.aborted) finish({ ok: false, fatal: true, reason: e.message });
    };

    const book = async () => {
      const now = serverNow();
      if (booking || finished || o.signal?.aborted || now < opensAt || now >= deadline) return;
      booking = true;
      try {
        const cookie = COOKIE;
        requirePlanLogin(await authorizedUser(cookie, o.signal, BOOKING_READ_TIMEOUT), o.login);
        const authorizedAt = serverNow();
        if (o.signal?.aborted || authorizedAt < opensAt || authorizedAt >= deadline) return;
        if (!o.dryRun) shots++;
        const result = await bookDeparture(trip, cookie, o);
        if (result.message) say(result.at, result.message);
        if (!result.retry) finish(result);
      } finally {
        booking = false;
      }
    };
    const look = async () => {
      const found = await findDeparture(route, { id: trip.dep?.id, login: o.login, signal: lookupSignal });
      if (finished || published || !found) return;
      trip.dep = found;
      published = true;
      next = opensAt;
      markDepartureReady(trip);
      lookupController.abort();
      say(serverNow() - opensAt, `departure #${found.id} appeared`);
    };
    const loop = () => {
      if (finished) return;
      const now = serverNow();
      // An already submitted request may still create a ticket. Wait for its
      // reply before stopping or moving to a fallback route.
      if (booking || (!o.signal?.aborted && !published && inflight && now >= deadline)) return;
      if (o.signal?.aborted) {
        const reason = o.signal.reason;
        return finish(reason instanceof AccessError
          ? { ok: false, fatal: true, reason: reason.message }
          : { ok: false, fatal: true, stopped: true, reason: 'stopped' });
      }
      if (now >= deadline) return finish({ ok: false, reason: `no luck after ${o.duration}s (last answer: ${lastMsg || 'none'})` });
      if (published && now < opensAt) {
        // The departure is ready. Wake at opening instead of polling it again.
        return scheduleWake(opensAt - now - 20);
      }
      const burst = now >= burstFrom && now <= burstTo;
      if (burst && next > now + BURST_GAP) next = now; // don't carry the slow pace into the burst
      if (now >= next && (published || inflight < (burst ? BURST_INFLIGHT : MAX_INFLIGHT))) {
        next = now + (burst ? BURST_GAP : o.interval);
        inflight++;
        const attempt = published ? book().catch(onErr) : look().catch(e => { if (!finished && !published) onErr(e); });
        attempt.finally(() => {
          inflight--;
          wake();
        });
        if (booking) return; // the booking reply will wake the scheduler
      }
      // spin through the burst (responses still get handled between turns),
      // otherwise sleep until the next request or the burst, whichever is first
      const t = serverNow();
      if (t >= burstFrom - 20 && t <= burstTo) return scheduleWake(0);
      const untilBurst = t < burstFrom - 20 ? burstFrom - 20 - t : Infinity;
      const untilWake = Math.min(next - t, untilBurst);
      if (TIMER_LEAD && untilWake > 0) return scheduleWake(untilWake - TIMER_LEAD);
      scheduleWake(Math.max(5, untilWake));
    };
    o.signal?.addEventListener('abort', wake, { once: true });
    loop();
  });
}

function markDepartureReady(trip) {
  // Use a monotonic clock for local latency, anchored no earlier than opening.
  trip.readyAt = performance.now() + Math.max(0, trip.retryFrom - serverNow());
}

async function bookDeparture(trip, cookie, { dryRun, log }) {
  const { dep, retryFrom: opensAt } = trip;
  if (dryRun) return { ok: true, dry: true, dep, at: serverNow() - opensAt };
  const startedAt = performance.now();
  const first = !trip.sentFirstRequest;
  trip.sentFirstRequest = true;
  const readyToSend = Math.max(0, Math.round(startedAt - trip.readyAt));
  let r;
  try {
    r = await request('POST', '/tickets/book', { departure_id: dep.id, to_campus: false }, cookie);
  } catch (e) {
    if (!(e instanceof SiteUnavailable)) throw e;
    if (first) log(`First booking request sent ${readyToSend}ms after the departure was ready. No usable reply after ${Math.round(performance.now() - startedAt)}ms.`);
    return { outage: true, uncertain: true, retryAfter: e.retryAfter };
  }
  if (first) log(`First booking request sent ${readyToSend}ms after the departure was ready. Site responded in ${Math.max(0, r.t1 - r.t0)}ms (HTTP ${r.status}).`);
  const at = r.t1 + clockOffset - opensAt;
  if (siteUnavailable(r)) return { outage: true, uncertain: true, retryAfter: r.retryAfter };
  if (r.ok) return { ok: true, at, dep };
  if (r.status === 429) return { ok: false, fatal: true, reason: 'the bus site asked you to slow down. Check your ticket before trying again.' };
  const msg = msgOf(r);
  const details = { at, message: `${r.status} ${msg}` };
  if (r.status === 401) return { ...details, ok: false, fatal: true, reason: 'session expired - refresh the cookie' };
  if (/already|d[eé]j[aà]/i.test(msg)) return { ...details, ok: false, already: true, msg };
  if (/full|no (more )?(seats?|places?)|complet|capacity/i.test(msg)) return { ...details, ok: false, reason: msg };
  return { ...details, retry: true };
}

function recoveryDeadline(route, trip) {
  const departure = Date.parse(trip.dep?.departure_time);
  if (Number.isFinite(departure)) return departure;
  if (trip.scheduled !== null) {
    const scheduled = nextTimeOfDay(route.departure_time, trip.scheduled);
    if (scheduled !== null) return scheduled;
  }
  return trip.retryFrom + UNKNOWN_DEPARTURE_WINDOW;
}

// Returns the matching ticket, false when the site shows no matching ticket,
// or null when the response is not enough to safely send a second request.
async function checkSubmittedTicket(dep, cookie, signal) {
  const r = await request('GET', '/tickets/latest', undefined, cookie, signal, BOOKING_READ_TIMEOUT);
  checkReadAvailability(r, 'Ticket lookup');
  if (r.status === 204 || (r.status === 404 && /^no (active )?tickets?( found)?[.!]?$/i.test(msgOf(r).trim()))) return false;
  if (!r.ok) return null;
  const ticket = r.data && Object.hasOwn(r.data, 'data') ? r.data.data : r.data;
  if (ticket === null) return false;
  const status = ticket && ticketStatus(ticket);
  const departure = ticket?.departure_id ?? ticket?.departure?.id ?? ticket?.departureId;
  if (/^cancell?ed$/i.test(status)) return false;
  if (departure == null || !['booked', 'waiting'].includes(status)) return null;
  return String(departure) === String(dep.id) ? ticket : false;
}

const readOutage = error => ({ outage: true, retryAfter: error.retryAfter, readStartedAt: error.readStartedAt });

async function recoverBooking(route, trip, firstFailure, o) {
  const { signal } = o;
  let { uncertain = false, shots = 0 } = firstFailure;
  const detectedAt = monotonicNow();
  let nextProbeAt = uncertain ? detectedAt : (firstFailure.readStartedAt ?? detectedAt) + RECOVERY_INTERVAL;
  let waitUntilAllowed = detectedAt + (firstFailure.retryAfter ?? 0);
  let verifyAbsenceAt = uncertain ? detectedAt + AMBIGUOUS_WRITE_PAUSE : 0;
  let deadline = recoveryDeadline(route, trip);
  const lookupLead = Math.min(o.early ?? RECOVERY_LOOKUP_LEAD, RECOVERY_LOOKUP_LEAD);
  let canCheckAhead = !uncertain && trip.dep?.id != null && trip.scheduled !== null && lookupLead >= RECOVERY_INTERVAL;
  const unconfirmed = { ok: false, fatal: true, unconfirmed: true };
  o.onPhase?.('recovering', null, route);
  o.log(`[${label(route)}] Bus site unavailable. Waiting to retry until ${clock(deadline)}.`);

  try {
    while (!signal?.aborted && serverNow() < deadline) {
      // A timed-out read already used some or all of its retry interval.
      // A server-directed wait is still measured from the failed response.
      const now = monotonicNow();
      const permittedAt = Math.max(nextProbeAt, waitUntilAllowed);
      const permittedIn = Math.max(0, permittedAt - now);
      let lookupIn = trip.retryFrom - serverNow();
      // Recheck a previously listed departure before opening if a whole probe
      // interval fits. An empty response still leaves the opening probe on time.
      if (canCheckAhead) {
        const lead = Math.min(lookupLead, lookupIn - permittedIn);
        if (lead >= RECOVERY_INTERVAL) lookupIn -= lead;
      }
      canCheckAhead = false;
      const delay = Math.max(permittedIn, lookupIn);
      if (delay > 0) {
        const until = Math.min(now + delay, monotonicNow() + deadline - serverNow());
        await sleepUntil(until, signal, monotonicNow, TIMER_LEAD || 1);
      }
      if (serverNow() >= deadline) break;
      const probeStartedAt = monotonicNow();
      if (probeStartedAt < permittedAt) continue;
      nextProbeAt = probeStartedAt + RECOVERY_INTERVAL;
      waitUntilAllowed = 0;

      try {
        const cookie = COOKIE;
        if (uncertain) {
          requirePlanLogin(await authorizedUser(cookie, signal, BOOKING_READ_TIMEOUT), o.login);
          const ticket = await checkSubmittedTicket(trip.dep, cookie, signal);
          if (ticket === null) continue;
          if (ticket) return { ok: true, recovered: true, ticket, dep: trip.dep, shots };
          // A positive match can confirm immediately. Check again after the
          // original write has had time to settle before acting on absence.
          if (probeStartedAt < verifyAbsenceAt) continue;
        }

        const dep = await findDeparture(route, { id: trip.dep?.id, login: o.login, cookie, signal });
        if (!dep) continue;
        trip.dep = dep;
        deadline = recoveryDeadline(route, trip);
        markDepartureReady(trip);
        if (serverNow() < trip.retryFrom) {
          await sleepUntil(Math.min(trip.retryFrom, deadline), signal);
          requirePlanLogin(await authorizedUser(COOKIE, signal, BOOKING_READ_TIMEOUT), o.login);
        }
        if (serverNow() >= deadline || signal?.aborted) break;
        if (cookie !== COOKIE || serverNow() < trip.retryFrom) continue;
        if (!o.dryRun) shots++;
        const result = await bookDeparture(trip, cookie, o);
        if (result.message) o.log(`[${label(route)}] ${result.message}`);
        if (result.outage) {
          uncertain = result.uncertain;
          nextProbeAt = monotonicNow();
          verifyAbsenceAt = nextProbeAt + AMBIGUOUS_WRITE_PAUSE;
          waitUntilAllowed = nextProbeAt + (result.retryAfter ?? 0);
        } else if (!result.retry) {
          return { ...result, recovered: result.ok, shots };
        } else {
          uncertain = false;
        }
      } catch (e) {
        if (signal?.aborted) break;
        if (!(e instanceof SiteUnavailable)) {
          if (uncertain) return unconfirmed;
          throw e;
        }
        waitUntilAllowed = monotonicNow() + e.retryAfter;
      }
    }
  } catch (e) {
    if (!signal?.aborted) throw e;
  }
  if (uncertain) return unconfirmed;
  if (signal?.aborted) return { ok: false, fatal: true, stopped: true };
  return { ok: false, fatal: true, reason: 'the selected departure or its retry window ended before booking could resume' };
}

export function describeResult(r) {
  if (!r) return 'Nothing to do.';
  if (r.unconfirmed) return 'Booking not confirmed. Check your ticket before trying again.';
  if (r.stopped) return 'Stopped.';
  if (r.dry) return `DRY RUN: departure #${r.dep?.id} was bookable at ${rel(r.at)} - a real run would have booked here.`;
  if (r.ticket && ticketStatus(r.ticket) === 'waiting') return 'Waitlist place confirmed after the bus site recovered.';
  if (r.ok && r.recovered) return r.ticket?.id == null ? 'Booked after the bus site recovered.' : `Booking confirmed after the outage (ticket #${r.ticket.id}).`;
  if (r.ok) return `BOOKED at ${rel(r.at)} after opening (${r.shots} request${r.shots === 1 ? '' : 's'})`;
  if (r.already) return `Server says: ${r.msg}`;
  return `Failed: ${r.reason}`;
}

// ---------- http / clock ----------

async function api(method, path, body) {
  // Capture the cookie so a concurrent GUI login cannot change the account
  // between checking its identity and sending this request.
  const cookie = COOKIE;
  if (method === 'GET' && path === '/auth/isAuth') return authenticate(cookie);
  await authorizedUser(cookie);
  return request(method, path, body, cookie);
}

async function sessionResponse(cookie, signal, timeoutMs, maxAge) {
  signal?.throwIfAborted();
  const session = verifiedSession;
  const age = session ? Date.now() - session.at : Infinity;
  if (session?.cookie === cookie && age >= 0 && age < maxAge) {
    assertAllowedLogin(session.response.data);
    return session.response;
  }
  return authenticate(cookie, signal, timeoutMs);
}

async function authorizedUser(cookie, signal, timeoutMs) {
  const r = await sessionResponse(cookie, signal, timeoutMs, IDENTITY_MAX_AGE);
  requireAuthenticated(r);
  return r.data;
}

function requirePlanLogin(user, login) {
  if (normalizeLogin(user.login) !== normalizeLogin(login)) {
    throw new BusError(`This plan was armed for ${login}. Switch back to that account or start a new plan.`);
  }
}

async function authenticate(cookie, signal, timeoutMs) {
  checkAccessConfiguration();
  // Identity comes from the authenticated bus endpoint, never a decoded JWT
  // or a login name supplied by the GUI. Redirects must not count as a login.
  const r = await request('GET', '/auth/isAuth', undefined, cookie, signal, timeoutMs);
  if (COOKIE === cookie) verifiedSession = null;
  if (r.ok && !siteUnavailable(r)) {
    assertAllowedLogin(r.data);
    if (COOKIE === cookie) verifiedSession = { cookie, response: r, at: Date.now() };
  }
  return r;
}

// The API normally returns JSON. A proxy can serve a maintenance page with
// HTTP 200, which must not be accepted as a successful booking or login.
const siteUnavailable = r => r.status === 408 || r.status >= 500 ||
  (r.ok && typeof r.data === 'string' && /^\s*</.test(r.data));

function checkReadAvailability(response, label) {
  if (response.status === 429) {
    const retryAfter = response.retryAfter > 0 ? response.retryAfter : RATE_LIMIT_DELAY;
    throw new SiteUnavailable(`${label} was rate limited.`, { startedAt: response.startedAt, retryAfter });
  }
  if (siteUnavailable(response)) throw new SiteUnavailable(`${label} returned HTTP ${response.status}.`, response);
}

async function request(method, path, body, cookie, signal, timeoutMs = 8000) {
  const startedAt = monotonicNow();
  const t0 = Date.now();
  const timeout = AbortSignal.timeout(timeoutMs);
  let retryAfter = 0;
  try {
    const res = await fetch(API + path, {
      method,
      redirect: 'error',
      headers: {
        cookie,
        origin: ORIGIN,
        referer: `${ORIGIN}/home`,
        accept: 'application/json, text/plain, */*',
        ...(body && { 'content-type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const t1 = Date.now();
    const retry = res.headers.get('retry-after');
    retryAfter = /^\d+$/.test(retry ?? '') ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - t1) || 0;
    const result = { ok: res.ok, status: res.status, t0, t1, startedAt, date: res.headers.get('date'), retryAfter };
    // These statuses already tell us to back off. A proxy can send the status
    // and Retry-After promptly while its error page takes seconds to finish.
    if (res.status === 429 || res.status === 408 || res.status >= 500) {
      void res.body?.cancel().catch(() => {});
      return { ...result, data: res.statusText };
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { ...result, data };
  } catch (e) {
    signal?.throwIfAborted();
    throw new SiteUnavailable(`Could not reach the bus site (${e.cause?.code ?? e.name}).`, { cause: e, startedAt, retryAfter });
  }
}

function msgOf(r) {
  const m = r.data?.message ?? r.data;
  return (Array.isArray(m) ? m.join('; ') : typeof m === 'string' ? m : JSON.stringify(m) ?? '').slice(0, 200);
}

// The server's Date header has 1s resolution; many samples at different
// sub-second phases narrow the offset down to tens of ms. We keep trusting the
// local clock unless the samples prove it wrong.
function setClockEstimate(lo, hi, ping) {
  clockOffset = lo <= hi ? Math.min(Math.max(0, lo), hi) : 0;
  oneWay = ping / 2;
  hasClockEstimate = true;
}

export async function syncClock(samples, signal, until = Infinity) {
  let lo = -Infinity, hi = Infinity;
  const rtts = [];
  for (let i = 0; i < samples; i++) {
    signal?.throwIfAborted();
    const remaining = Math.floor(until - serverNow());
    if (remaining < 250) break;
    const r = await authenticate(COOKIE, signal, Math.min(BOOKING_READ_TIMEOUT, remaining)).catch(() => null);
    if (!r || siteUnavailable(r) || r.status === 429) break;
    const d = Date.parse(r.date);
    if (d) {
      lo = Math.max(lo, d - r.t1);
      hi = Math.min(hi, d + 999 - r.t0);
      rtts.push(r.t1 - r.t0);
    }
    const pause = Math.min(20 + Math.random() * 100, until - serverNow());
    if (pause > 0) await sleep(pause, signal);
  }
  if (!rtts.length) return 'clock sync failed - using your PC clock';
  rtts.sort((a, b) => a - b);
  setClockEstimate(lo, hi, rtts[rtts.length >> 1]);
  const off = Math.round(clockOffset);
  const skew = off === 0 ? 'in sync with the server' : `${Math.abs(off)}ms ${off > 0 ? 'behind' : 'ahead of'} the server`;
  return `ping ~${Math.round(oneWay * 2)}ms, your clock is ${skew} (+-${Math.round((hi - lo) / 2)}ms)`;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(t); reject(signal.reason); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Near the target time, check each event-loop turn so pending I/O and Stop
// can still run without waiting on a coarse timer.
async function sleepUntil(t, signal, now = serverNow, lead = 25) {
  for (;;) {
    signal?.throwIfAborted();
    const left = t - now();
    if (left <= 0) return;
    if (left > lead + 5) await sleep(left - lead, signal);
    else await new Promise(resolve => setImmediate(resolve));
  }
}

async function waitUntil(until, signal, tick) {
  while (serverNow() < until) {
    tick();
    await sleep(Math.min(1000, until - serverNow()), signal);
  }
}

// Stop the computer from going to sleep until the returned function is called
// (or this process exits). A closed laptop lid can still force sleep.
export function keepAwake() {
  const pid = String(process.pid);
  let cmd, args;
  if (process.platform === 'darwin') [cmd, args] = ['caffeinate', ['-i', '-w', pid]];
  else if (process.platform === 'win32') {
    const ps = `$k = Add-Type -Name A -Namespace KeepAwake -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'
[void]$k::SetThreadExecutionState([uint32]2147483649)
Wait-Process -Id ${pid}`;
    [cmd, args] = ['powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')]];
  } else [cmd, args] = ['systemd-inhibit', ['--what=idle:sleep', '--who=bus', '--why=waiting to book a bus', 'tail', `--pid=${pid}`, '-f', '/dev/null']];
  const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
  child.on('error', () => {}); // not available: just don't keep awake
  child.unref(); // must not keep this program running by itself
  const release = () => child.kill();
  process.once('exit', release);
  return release;
}

// ---------- formatting ----------

let hour12 = false;
export const useHour12 = on => { hour12 = !!on; };

function fmtTime(h, m, s) {
  const rest = `${String(m).padStart(2, '0')}${s == null ? '' : `:${String(s).padStart(2, '0')}`}`;
  return hour12 ? `${h % 12 || 12}:${rest} ${h < 12 ? 'AM' : 'PM'}` : `${String(h).padStart(2, '0')}:${rest}`;
}

export const clock = ms => { const d = new Date(ms); return fmtTime(d.getHours(), d.getMinutes(), d.getSeconds()); };

// "21:00:00" (as the site sends departure times) -> "21:00" or "9:00 PM"
function hhmm(str) {
  const [h, m] = String(str).split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? fmtTime(h, m) : String(str).slice(0, 5);
}
export const rel = ms => `${ms >= 0 ? '+' : ''}${Math.round(ms)}ms`;

export function dur(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}h ` : ''}${String(m).padStart(2, '0')}m ${String(s % 60).padStart(2, '0')}s`;
}
