import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';

test('Linux screen locking uses the first available locker', async t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const { execFile, spawn } = childProcess;
  const env = { XDG_SEAT_PATH: process.env.XDG_SEAT_PATH, XDG_SESSION_ID: process.env.XDG_SESSION_ID };
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    Object.assign(childProcess, { execFile, spawn });
    syncBuiltinESMExports();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  delete process.env.XDG_SEAT_PATH;
  delete process.env.XDG_SESSION_ID;
  const calls = [];
  let ftLock = 'missing';
  let accept = () => false;
  let detached = false;
  let unreferenced = false;
  childProcess.spawn = (command, args = [], options) => {
    calls.push([command, ...args]);
    detached = options?.detached;
    const child = new EventEmitter();
    child.unref = () => { unreferenced = true; };
    process.nextTick(() => {
      if (ftLock === 'missing') {
        child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
        child.emit('close', -2);
        return;
      }
      child.emit('spawn');
      if (ftLock !== 'running') {
        const code = ftLock === 'failed' ? 1 : 0;
        child.emit('exit', code, null);
        child.emit('close', code, null);
      }
    });
    return child;
  };
  childProcess.execFile = (command, args, options, callback) => {
    calls.push([command, ...args]);
    const error = accept(command, args) ? null : new Error('unavailable');
    process.nextTick(callback, error, '', '');
    return new EventEmitter();
  };
  syncBuiltinESMExports();
  const { lockScreen } = await import('../screen-lock.mjs?mocked-linux');

  await t.test('an active foreground ft_lock stays running', async () => {
    ftLock = 'running';
    assert.equal(await lockScreen(), 'ft_lock');
    assert.deepEqual(calls.splice(0), [['ft_lock']]);
    assert.equal(detached, true);
    assert.equal(unreferenced, true);
  });

  await t.test('a successful short-lived ft_lock also completes the lock request', async () => {
    ftLock = 'succeeded';
    assert.equal(await lockScreen(), 'ft_lock');
    assert.deepEqual(calls.splice(0), [['ft_lock']]);
  });

  await t.test('LightDM takes precedence even when ft_lock exits successfully', async () => {
    ftLock = 'succeeded';
    process.env.XDG_SEAT_PATH = '/org/freedesktop/DisplayManager/Seat0';
    accept = command => command === 'dm-tool';
    assert.equal(await lockScreen(), 'dm-tool');
    assert.deepEqual(calls.splice(0), [['dm-tool', 'lock']]);
    delete process.env.XDG_SEAT_PATH;
  });

  await t.test('LightDM tries its companion locker if dm-tool fails', async () => {
    process.env.XDG_SEAT_PATH = '/org/freedesktop/DisplayManager/Seat0';
    accept = command => command === 'light-locker-command';
    assert.equal(await lockScreen(), 'light-locker-command');
    assert.deepEqual(calls.splice(0), [['dm-tool', 'lock'], ['light-locker-command', '--lock']]);
    delete process.env.XDG_SEAT_PATH;
  });

  await t.test('direct D-Bus lockers are tried before generic commands', async () => {
    ftLock = 'failed';
    accept = (command, args) => command === 'gdbus' && args.includes('org.freedesktop.ScreenSaver.Lock');
    assert.equal(await lockScreen(), 'gdbus');
    const attempts = calls.splice(0);
    assert.ok(attempts.some(([cmd, ...args]) => cmd === 'gdbus' && args.includes('org.gnome.ScreenSaver.Lock')));
    assert.equal(attempts.at(-1)[0], 'gdbus');
    assert.ok(!attempts.some(([cmd]) => cmd === 'xdg-screensaver' || cmd === 'loginctl'));
  });

  await t.test('desktop fallbacks precede loginctl, which targets the current session', async () => {
    ftLock = 'missing';
    process.env.XDG_SESSION_ID = 'c42';
    accept = command => command === 'loginctl';
    assert.equal(await lockScreen(), 'loginctl');
    const attempts = calls.splice(0);
    assert.deepEqual(attempts.filter(([cmd]) => ['xflock4', 'light-locker-command', 'xdg-screensaver'].includes(cmd)),
      [['xflock4'], ['light-locker-command', '--lock'], ['xdg-screensaver', 'lock']]);
    assert.deepEqual(attempts.at(-1).slice(-2), ['lock-session', 'c42']);
  });

  await t.test('all commands failing reports that the screen could not be locked', async () => {
    delete process.env.XDG_SESSION_ID;
    accept = () => false;
    await assert.rejects(lockScreen(), /lock/i);
    assert.equal(calls.at(-1).at(-1), 'lock-session');
  });
});
