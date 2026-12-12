import { execFile } from 'node:child_process';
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
      commands = [['xdg-screensaver', 'lock'], ['loginctl', '--no-ask-password', 'lock-session']];
      failure = 'The desktop did not accept the screen lock. Check that this session supports xdg-screensaver or loginctl.';
      break;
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
