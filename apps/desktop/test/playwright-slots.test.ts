// carries: apps/desktop/playwright.config.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const here = import.meta.dirname;

function listWorker(
  t: TestContext,
  slot: number,
  ready: number[],
  deadline = Date.now() + 45_000,
  extraEnv: Record<string, string | undefined> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'slots-'));
  const files = ['g2', 'g365', 'others-done'].map(name => join(dir, name));
  const mark = (index: number) => writeFileSync(files[index], '');
  ready.forEach(mark);
  const log = join(dir, 'list.txt');
  const fd = openSync(log, 'w');
  const cli = join(here, '../../..', 'node_modules/playwright/cli.js');
  const child = spawn(process.execPath, [cli, 'test', '--list', 'workspace-add.spec.ts'], {
    cwd: join(here, '..'),
    stdio: ['ignore', fd, fd],
    env: {
      ...process.env,
      PWTEST_CACHE_DIR: join(dir, 'cache'),
      CLIENT_BROWSER_WORKERS: '9',
      TEST_PARALLEL_INDEX: String(slot),
      CLIENT_BROWSER_LATE_AFTER: files.join(':'),
      CLIENT_BROWSER_LATE_DEADLINE: String(deadline),
      ...extraEnv,
    },
  });
  closeSync(fd);
  const done = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await done;
    rmSync(dir, { recursive: true, force: true });
  });
  const output = () => readFileSync(log, 'utf8');
  async function listed() {
    const [code] = await done;
    assert.equal(code, 0, output());
    assert.match(output(), /^Total: [1-9]/m);
  }
  return { child, done, listed, output, files, mark };
}

test('a browser worker past the eighth waits for every file it is given', { timeout: 60_000 }, async t => {
  const late = [[0, 1], [0, 2], []].map(ready => listWorker(t, 8, ready));
  await listWorker(t, 7, []).listed();
  for (const worker of late) {
    assert.equal(worker.child.exitCode, null);
    assert.equal(worker.output(), '');
    worker.files.forEach((_, index) => worker.mark(index));
  }
  await Promise.all(late.map(worker => worker.listed()));
});

test('CLIENT_BROWSER_LATE_FROM shifts which slots wait, and empty CLIENT_BROWSER_LATE_AFTER lets all slots start at once', { timeout: 60_000 }, async t => {
  const waiting = listWorker(t, 6, [], Date.now() + 45_000, { CLIENT_BROWSER_LATE_FROM: '6' });
  await listWorker(t, 5, [], Date.now() + 45_000, { CLIENT_BROWSER_LATE_FROM: '6' }).listed();
  await listWorker(t, 8, [], Date.now() + 45_000, { CLIENT_BROWSER_LATE_AFTER: '' }).listed();
  assert.equal(waiting.child.exitCode, null);
  waiting.files.forEach((_, index) => waiting.mark(index));
  await waiting.listed();
});

test('a browser worker that waits too long fails and names the missing files', async t => {
  const worker = listWorker(t, 8, [1], Date.now() - 1);
  const [code] = await worker.done;
  assert.notEqual(code, 0);
  const error = worker.output();
  assert.match(error, /slot 8/);
  assert.ok(error.includes(worker.files[0]));
  assert.ok(error.includes(worker.files[2]));
  assert.ok(!error.includes(worker.files[1]));
});

test('every spec server on a fixed offset from the fixture port stays inside its worker\'s port block', { timeout: 10_000 }, () => {
  const block = Number(/^const SLOT_PORTS = (\d+);$/m.exec(readFileSync(join(here, '..', 'playwright.config.ts'), 'utf8'))?.[1]);
  assert.ok(block > 0, 'playwright.config.ts declares SLOT_PORTS');
  const offsets: [string, number][] = [];
  for (const name of readdirSync(here).sort()) {
    if (!/\.(ts|tsx|mjs)$/.test(name)) continue;
    const text = readFileSync(join(here, name), 'utf8');
    for (const m of text.matchAll(/CLIENT_FIXTURE_PORT\b[^\n;]*?\)\s*\+\s*(\d+)/g)) offsets.push([name, Number(m[1])]);
    for (const [, held] of text.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*Number\(process\.env\.CLIENT_FIXTURE_PORT\b[^;\n]*\)\s*;/g)) {
      for (const m of text.matchAll(new RegExp(`\\b${held}\\s*\\+\\s*(\\d+)`, 'g'))) offsets.push([name, Number(m[1])]);
    }
  }
  assert.ok(offsets.length > 0, 'the specs with servers of their own (pwa-host, connection-offline, …) are found');
  assert.deepEqual(offsets.filter(([, offset]) => offset >= block), [], `offsets must be below SLOT_PORTS (${block})`);
});
