import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

// Use an isolated copy because the verifier reads its grant beside the module.
async function fixture(t, { initialCookie = 'sid=demo', firstReadUnavailable = false, bookingReply, ticketReply } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bus-preparation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const payload = Buffer.from(JSON.stringify({ version: 1, app: 'bus-sniper', logins: ['demo', 'other'], expiresAt: null }));
  const grant = { payload: payload.toString('base64url'), signature: sign(null, payload, privateKey).toString('base64url') };
  const file = join(dir, 'cookie.txt');
  await Promise.all([
    ...['core.mjs', 'access.mjs'].map(name => copyFile(new URL(`../${name}`, import.meta.url), join(dir, name))),
    writeFile(join(dir, 'access-public.pem'), publicKey.export({ type: 'spki', format: 'pem' })),
    writeFile(join(dir, 'access.json'), JSON.stringify(grant)),
    writeFile(file, initialCookie),
  ]);

  const origin = 'http://bus.invalid';
  const saved = { BUS_COOKIE: process.env.BUS_COOKIE, BUS_ORIGIN: process.env.BUS_ORIGIN };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.BUS_COOKIE;
  process.env.BUS_ORIGIN = origin;
  const route = { id: 7, available_time: '08:00:00' };
  const departure = { id: 44, route_id: 7, departure_time: '2030-06-01T10:00:00Z' };
  const opensAt = Date.parse('2030-06-01T08:00:00Z');
  let wallTime = opensAt - (firstReadUnavailable ? 1000 : 10);
  let started;
  t.mock.method(Date, 'now', () => wallTime + (started === undefined ? 0 : Math.floor(performance.now() - started)));
  const checks = [], reads = [], posts = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const { origin: host, pathname } = new URL(url);
    assert.equal(host, origin);
    const cookie = opts.headers.cookie;
    if (pathname === '/api/auth/isAuth') {
      checks.push(cookie);
      return Response.json({ login: cookie === 'sid=other' ? 'other' : 'demo' });
    }
    if (pathname === '/api/departure/current') {
      reads.push(Date.now());
      if (firstReadUnavailable && reads.length === 1) return new Response(null, { status: 503 });
      return Response.json([departure]);
    }
    if (opts.method === 'POST' && pathname === '/api/tickets/book') {
      posts.push({ at: Date.now(), cookie, body: JSON.parse(opts.body) });
      return bookingReply ? bookingReply() : Response.json({ id: 9 });
    }
    if (pathname === '/api/tickets/latest' && ticketReply) return ticketReply(departure);
    return Response.json({ message: 'Unexpected request' }, { status: 404 });
  });

  const bus = await import(pathToFileURL(join(dir, 'core.mjs')).href);
  bus.useCookieFile(file);
  bus.reloadCookie();
  assert.equal((await bus.whoami()).login, 'demo');
  const run = relogin => bus.runPlan([route], {
    login: 'demo', departures: new Map([[route.id, departure]]), duration: 2,
    signal: t.signal, relogin,
    onPhase(phase) {
      // Let the engine see the published departure before moving the clock to opening.
      if (phase === 'firing') setImmediate(() => { wallTime = opensAt; started = performance.now(); });
      if (phase === 'recovering') started = performance.now();
    },
  });
  const checkBooking = cookie => {
    assert.equal(posts.length, 1);
    assert.ok(posts[0].at >= opensAt, 'sent before booking opened');
    assert.equal(posts[0].cookie, cookie);
    assert.deepEqual(posts[0].body, { departure_id: departure.id, to_campus: false });
  };
  return { bus, file, run, checks, reads, opensAt, posts, checkBooking };
}

test('late arming reuses a fresh identity and sends once at opening', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).ok, true);
  assert.deepEqual(f.checks, ['sid=demo']);
  f.checkBooking('sid=demo');
});

test('renewal uses the identity verified when the new cookie was saved', { timeout: 5000 }, async t => {
  const jwt = 'sid=a.' + Buffer.from(JSON.stringify({ exp: 1 })).toString('base64url') + '.b';
  const f = await fixture(t, { initialCookie: jwt });
  assert.equal((await f.run(() => f.bus.saveCookie('sid=renewed'))).ok, true);
  assert.deepEqual(f.checks, [jwt, 'sid=renewed']);
  f.checkBooking('sid=renewed');
});

test('switching to another allowed login during preparation stops the booking', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await writeFile(f.file, 'sid=other');
  await assert.rejects(f.run(), /armed for demo/i);
  assert.deepEqual(f.checks, ['sid=demo', 'sid=other']);
  assert.equal(f.posts.length, 0);
});

test('after a 503 the listed departure is verified before opening and booked at opening', { timeout: 5000 }, async t => {
  const f = await fixture(t, { firstReadUnavailable: true });
  const result = await f.run();
  assert.ok(result.ok && result.recovered);
  assert.equal(f.reads.length, 2);
  assert.ok(f.reads[1] < f.opensAt, 'recovery lookup started after opening');
  f.checkBooking('sid=demo');
});

for (const retryAfter of [0, 1]) {
  const timing = retryAfter ? 'honors Retry-After before checking the ticket' : 'checks the ticket immediately';
  test(`an ambiguous booking ${timing} and confirms without a duplicate`, { timeout: 5000 }, async t => {
    let replyAt, timer, timerFired = false;
    const checks = [];
    t.after(() => clearTimeout(timer));
    const f = await fixture(t, {
      bookingReply() {
        replyAt = performance.now();
        // An immediate confirmation can finish before this timer gets a turn,
        // even when the test process is briefly descheduled by the OS.
        timer = setTimeout(() => { timerFired = true; }, 50);
        const headers = retryAfter ? { 'Retry-After': String(retryAfter) } : {};
        return new Response(null, { status: 503, headers });
      },
      ticketReply(dep) {
        checks.push({ elapsed: performance.now() - replyAt, timerFired });
        return Response.json({ id: 19, departure_id: dep.id, status: 'booked' });
      },
    });
    const result = await f.run();
    assert.ok(result.ok && result.recovered);
    assert.equal(result.ticket.id, 19);
    assert.equal(checks.length, 1);
    if (retryAfter) assert.ok(checks[0].elapsed >= retryAfter * 1000, 'confirmation ignored Retry-After');
    else assert.equal(checks[0].timerFired, false, 'first confirmation waited for another polling interval');
    f.checkBooking('sid=demo');
  });
}
