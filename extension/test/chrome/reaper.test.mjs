// Run: node extension/test/chrome/reaper.test.mjs   (headless Chrome at process.env.CHROME, else Google Chrome's path)
// The harness leaves no Chrome behind: a test process killed outright (SIGKILL, which runs none of its exit or signal
// handlers) has its throwaway Chrome killed and its dir removed by the reaper launchChrome starts (chrome-reaper.mjs),
// and that Chrome lives as long as the test does. Two leaked Chromes once ran for 13 h, each with a menu-bar item.
import assert from 'node:assert';
import console from 'node:console';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { launchChrome, requireChrome, tempDir, until } from './chrome-bridge.mjs';

// Ceilings (a busy runner is slow): the child's Chrome to start, the reaper to act (it polls every 500 ms); and how
// long a living test's Chrome is watched
const START_MS = 40000, REAP_MS = 15000, STILL_MS = 2000;
// The child's one line: its Chrome's pid and the throwaway dir that holds the Chrome's profile
const TAG = 'CHROME ';

// Whether pid is running (EPERM: it runs as another user, so it runs)
const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
// The processes whose command line names dir: the Chrome and its helpers (renderer, GPU, network) all carry its profile
const holding = dir => execFileSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8' }).split('\n')
  .filter(l => l.includes(dir)).map(l => Number(l.trim().split(/\s+/)[0]));

if (process.argv[2] === '--child') {
  // A test process with a Chrome, killed by the parent before it ever closes that Chrome
  const dir = tempDir('bm-reaper-');
  const chrome = await launchChrome({ dir });
  process.stdout.write(`${TAG}${JSON.stringify({ pid: chrome.pid, dir })}\n`);
  setInterval(() => {}, STILL_MS);
} else {
  requireChrome('reaper.test');
  const failures = [];
  const check = async (name, fn) => {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failures.push(name);
      console.log(`FAIL ${name}\n  ${e.message}`);
    }
  };
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child'],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  try {
    const started = () => out.split('\n').find(l => l.startsWith(TAG));
    const line = await until(started, START_MS, 'the child never started Chrome');
    const { pid, dir } = JSON.parse(line.slice(TAG.length));
    await check('a running test keeps its Chrome: the reaper leaves it while the test lives', async () => {
      await sleep(STILL_MS);
      assert.ok(alive(pid), `Chrome ${pid} died while its test still ran`);
    });
    child.kill('SIGKILL');
    await check('a test killed outright (SIGKILL) leaves no Chrome, helper or dir: its reaper ends them', async () => {
      await until(() => !alive(pid), REAP_MS, `Chrome ${pid} still runs ${REAP_MS} ms after its test was killed`);
      await until(() => !holding(dir).length, REAP_MS, `still running on ${dir}: ${holding(dir).join(' ')}`);
      await until(() => !existsSync(dir), REAP_MS, `${dir} is still there ${REAP_MS} ms after its Chrome went`);
    });
  } catch (e) {
    failures.push('setup');
    console.log(`FAIL setup\n  ${e.message}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  if (failures.length) {
    console.log(`reaper.test: ${failures.length} check(s) failed`);
    process.exit(1);
  }
  console.log('reaper.test OK');
  process.exit(0);
}
