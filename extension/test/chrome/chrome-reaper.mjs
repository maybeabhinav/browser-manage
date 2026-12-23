// chrome-reaper (run detached by chrome-bridge's launchChrome, one per Chrome): ends a test's throwaway Chrome once
// the test process is gone for any reason. The test's own exit and signal handlers can't run when it is killed
// outright (SIGKILL: a timeout's last resort, a killed shell), and its Chrome then lived on (with a search item in the
// macOS menu bar per Chrome). Every process whose command line names the throwaway profile is killed (the Chrome and
// its helpers; no other process can name that path, and a reused pid doesn't), then the dir is removed, again until
// both are gone: a helper that outlives the browser process for a moment still writes into the profile. While the test
// lives the reaper only watches, and it exits when the Chrome is gone (the test's own close removes the dir).
// Usage: node chrome-reaper.mjs <test pid> <chrome pid> <dir>   (dir holds the Chrome's profile, as launchChrome
// makes it)
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

const [testPid, chromePid] = process.argv.slice(2, 4).map(Number);
const dir = process.argv[4];
const profile = join(dir, 'profile');
// How often the test is looked at; how often and how long the clean-up is tried
const WATCH_MS = 500, RETRY_MS = 200, CLEAN_MS = 10000;

// Whether pid is running (signal 0 checks without sending; EPERM means it runs as another user: not ours, alive)
const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
// The processes running on the profile (this one's command line names dir, never the profile)
const onProfile = () => {
  try {
    return execFileSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8' }).split('\n')
      .filter(l => l.includes(profile)).map(l => Number(l.trim().split(/\s+/)[0]));
  } catch {
    return [];
  }
};

while (alive(testPid)) {
  if (!alive(chromePid)) process.exit(0);
  await sleep(WATCH_MS);
}
for (const end = Date.now() + CLEAN_MS; Date.now() < end; await sleep(RETRY_MS)) {
  const pids = onProfile();
  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* a helper is still writing: tried again */ }
  if (!pids.length && !existsSync(dir)) break;
}
