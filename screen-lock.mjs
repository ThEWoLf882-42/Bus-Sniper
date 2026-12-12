import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const windowsLock = `$ErrorActionPreference = 'Stop'
$desktop = Add-Type -Name Desktop -Namespace Bus -PassThru -MemberDefinition '[DllImport("user32.dll")] public static extern bool LockWorkStation();'
if (-not $desktop::LockWorkStation()) { exit 1 }`;

// A successful request means the OS accepted the command. The desktop handles
// the actual lock, which can happen after the command exits.
export async function lockScreen() {
  let commands, failure;
  switch (process.platform) {
    case 'linux':
      return lockLinuxScreen();
    case 'win32':
      commands = [['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsLock, 'utf16le').toString('base64')]];
      failure = 'Windows could not lock this desktop session.';
      break;
    case 'darwin':
      commands = [['/usr/bin/osascript', '-e', 'tell application "System Events" to keystroke "q" using {control down, command down}']];
      failure = 'macOS could not send the Lock Screen shortcut. Check Accessibility and Automation permissions for the app that launched Bus Sniper.';
      break;
    default:
      throw new Error(`Screen locking is unavailable on ${process.platform}.`);
  }

  let cause;
  for (const [command, ...args] of commands) {
    try {
      await run(command, args, { timeout: 10_000, windowsHide: true });
      return;
    } catch (error) {
      cause = error;
    }
  }
  throw new Error(failure, { cause });
}

async function lockLinuxScreen() {
  const seatPath = process.env.XDG_SEAT_PATH ?? '';
  const sessionId = process.env.XDG_SESSION_ID ?? '';
  const hasLightDmSeat = /^\/org\/freedesktop\/DisplayManager\/Seat\w+$/.test(seatPath);
  const campusLock = ['ft_lock'];
  const lightLocker = ['light-locker-command', '--lock'];
  const commands = [
    // An installed ft_lock can exit without locking this LightDM seat.
    ...(hasLightDmSeat ? [['dm-tool', 'lock'], lightLocker] : [campusLock]),
    ['gdbus', 'call', '--session', '--dest', 'org.gnome.ScreenSaver',
      '--object-path', '/org/gnome/ScreenSaver', '--method', 'org.gnome.ScreenSaver.Lock'],
    ...['/ScreenSaver', '/org/freedesktop/ScreenSaver'].map(path => [
      'gdbus', 'call', '--session', '--dest', 'org.freedesktop.ScreenSaver',
      '--object-path', path, '--method', 'org.freedesktop.ScreenSaver.Lock',
    ]),
    ['xflock4'],
    ...(hasLightDmSeat ? [campusLock] : [lightLocker]),
    ['xdg-screensaver', 'lock'],
    ['loginctl', '--no-ask-password', 'lock-session',
      ...(/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(sessionId) ? [sessionId] : [])],
  ];

  let cause;
  for (const [command, ...args] of commands) {
    try {
      if (command === 'ft_lock') await requestCampusLock();
      else await run(command, args, { timeout: 3000 });
      return command;
    } catch (error) {
      cause = error;
    }
  }
  throw new Error('The desktop did not accept the screen lock. Start Bus Sniper from the workstation’s own desktop terminal.', { cause });
}

function requestCampusLock() {
  return new Promise((resolve, reject) => {
    // A locker may stay in the foreground until unlock. Leave it running
    // independently while still catching missing commands and launch failures.
    const child = spawn('ft_lock', [], { detached: true, stdio: 'ignore' });
    const startup = setTimeout(() => {
      child.unref();
      resolve();
    }, 1000);
    child.once('error', error => {
      clearTimeout(startup);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(startup);
      if (code === 0) resolve();
      else reject(new Error(`ft_lock exited with ${signal ?? code}`));
    });
  });
}
