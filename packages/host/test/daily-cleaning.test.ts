// carries: packages/host/src/daily-cleaning.ts
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startDailyCleaning } from '../src/daily-cleaning.ts';

const unix = { skip: process.platform === 'win32' && 'needs sh', timeout: 60_000 };

async function until(done: () => boolean, what: string) {
  for (const end = Date.now() + 20_000; !done(); await delay(10)) assert.ok(Date.now() < end, `not within 20 s: ${what}`);
}

/** A fake pf that keeps a line of its arguments a run, then does `act`. */
async function fakePf(t: TestContext, act: string) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-daily-cleaning-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pf = join(dir, 'pf');
  const lines = (name: string) => { try { return readFileSync(join(dir, name), 'utf8').split('\n').slice(0, -1); } catch { return []; } };
  writeFileSync(pf, `#!/bin/sh\nD='${dir}'\nprintf '%s\\n' "$*" >> "$D/runs"\n${act}\n`, { mode: 0o755 });
  return { pf, env: { PATH: '/usr/bin:/bin' }, runs: () => lines('runs'), lines };
}

test('the host cleans after a start and then once a day', unix, async t => {
  const report = JSON.stringify({ ok: false, checks: [{ name: 'config', status: 'fail', detail: 'no' },
    { name: 'workspace scratch', status: 'pass', detail: 'pruned 2 batch(es)' },
    { name: 'capsule retention', status: 'warn', detail: 'kept 1', cell: 'team' }] });
  // Exit 1, a report with a failed check; the second run gives none.
  const fake = await fakePf(t, `[ "$(wc -l < "$D/runs")" -eq 2 ] && { echo 'went wrong' >&2; exit 1; }\necho '${report}'\nexit 1`);
  const logged: string[] = [];
  const cleaning = startDailyCleaning({ ...fake, log: line => logged.push(line), firstMs: 300, everyMs: 50 });
  t.after(() => cleaning.stop());
  await delay(50);
  assert.deepEqual(fake.runs(), [], 'the first cleaning waits');
  await until(() => logged.length >= 5, 'three runs logged');
  assert.deepEqual(new Set(fake.runs()), new Set(['--json doctor --prune-scratch --prune-repos']));
  const rows = ['[cleaning] workspace scratch: pass — pruned 2 batch(es)', '[cleaning] capsule retention (team): warn — kept 1'];
  assert.deepEqual([logged.slice(0, 2), logged.slice(3, 5)], [rows, rows]);
  assert.match(logged[2]!, /^\[cleaning\] .*went wrong/s);

  cleaning.stop();
  await delay(200);
  const [runs, said] = [fake.runs().length, logged.length];
  await delay(300);
  assert.deepEqual([fake.runs().length, logged.length], [runs, said], 'a stopped cleaning runs no more');
});

test('a stop ends the cleaning under way', unix, async t => {
  const fake = await fakePf(t, 'echo $$ > "$D/pid"\nexec sleep 60');
  const logged: string[] = [];
  const cleaning = startDailyCleaning({ ...fake, log: line => logged.push(line), firstMs: 1, everyMs: 1 });
  t.after(() => cleaning.stop());
  await until(() => fake.lines('pid').length === 1, 'a run under way');
  const pid = Number(fake.lines('pid')[0]);
  cleaning.stop();
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  await until(() => !alive(), 'the run ended');
  assert.deepEqual([fake.runs().length, logged], [1, []]);
});
