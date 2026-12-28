import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'capacity-'));
process.env.MERIDIAN_CAPACITY_DIR = home;
const modulePath = new URL('../shared/test-capacity.mjs', import.meta.url);
const cli = fileURLToPath(modulePath);
const { capacityStatus, setCapacity, isWaiting } = await import(modulePath);
const children = new Set();
function start(id, script, nested = false) {
  const cwd = join(home, `project-${id % 2}`, String(id));
  mkdirSync(cwd, { recursive: true });
  const wrapper = [cli, '--', process.execPath];
  const child = spawn(process.execPath, [...wrapper, ...(nested ? wrapper : []), '-e', script], { cwd, stdio: ['ignore', 'ignore', 'inherit'] });
  children.add(child);
  child.done = new Promise(resolve => child.once('close', code => { children.delete(child); resolve(code); }));
  return { child, cwd };
}
async function until(predicate) {
  for (let n = 0; n < 200; n++) {
    if (predicate()) return;
    await sleep(80);
  }
  assert.fail(JSON.stringify(capacityStatus()));
}
const block = `const fs=require('node:fs'); fs.writeFileSync('pid',String(process.pid)); setInterval(()=>{if(fs.existsSync('go')) process.exit(0)},50)`;

test('shared capacity, ordered waits, cancellation, crash, restart, nesting and failure', {timeout: 60000}, async t => {
  t.after(async () => {
    for (const child of children) child.kill();
    await until(() => !capacityStatus().running.length && !capacityStatus().waiting.length);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  assert.deepEqual(capacityStatus(), { limit: 3, running: [], waiting: [] });
  assert.throws(() => setCapacity(0));
  const jobs = [];
  for (let i = 0; i < 6; i++) {
    jobs.push(start(i, block));
    await until(() => i < 3 ? existsSync(join(jobs[i].cwd, 'pid')) : isWaiting(jobs[i].cwd));
  }
  assert.deepEqual(capacityStatus().running, jobs.slice(0, 3).map(j => j.cwd));
  assert.deepEqual(capacityStatus().waiting, jobs.slice(3).map(j => j.cwd));
  const fresh = await import(`${modulePath}?restart`);
  assert.deepEqual(fresh.capacityStatus(), capacityStatus());
  jobs[4].child.kill('SIGKILL');
  await until(() => !isWaiting(jobs[4].cwd));
  const pid = Number(readFileSync(join(jobs[0].cwd, 'pid')));
  jobs[0].child.kill('SIGKILL');
  await until(() => existsSync(join(jobs[3].cwd, 'pid')));
  assert.throws(() => process.kill(pid, 0), {code:'ESRCH'});
  assert.equal(capacityStatus().running.length, 3);
  assert.equal(isWaiting(jobs[5].cwd), true);
  for (const job of jobs) writeFileSync(join(job.cwd, 'go'), '');
  await Promise.all(jobs.map(job => job.child.done));
  assert.ok(existsSync(join(jobs[5].cwd, 'pid')));
  assert.ok(!existsSync(join(jobs[4].cwd, 'pid')));
  setCapacity(1);
  const lost = start(6, `require('node:fs').writeFileSync('supervisor', String(process.ppid)); ${block}`);
  await until(() => existsSync(join(lost.cwd, 'pid')));
  process.kill(Number(readFileSync(join(lost.cwd, 'supervisor'))), 'SIGKILL');
  assert.notEqual(await lost.child.done, 0);
  assert.throws(() => process.kill(Number(readFileSync(join(lost.cwd, 'pid'))), 0), {code:'ESRCH'});
  assert.equal(await start(7, 'process.exit(13)', true).child.done, 13);
  const crashed = spawn(process.execPath, ['--input-type=module', '-e', `const m=await import(${JSON.stringify(modulePath.href)});await m.acquireCapacity();process.exit(1)`]);
  await new Promise(resolve => crashed.on('close', resolve));
  assert.deepEqual(capacityStatus(), { limit: 1, running: [], waiting: [] });
  assert.equal(await start(8, 'process.exit(0)').child.done, 0);
});
