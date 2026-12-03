// carries: v0.3.0/workstation/service/pf-run.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { pfConcurrency, requestAborted, runPf } from '../pf-run.ts';

// A stand-in pf: argv[0] picks the behaviour; every run records argv, the env keys and stdin beside itself.
const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const [mode] = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
appendFileSync(join(dirname(process.argv[1]), 'runs.jsonl'), JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env).sort(), stdin }) + '\\n');
const out = value => process.stdout.write(JSON.stringify(value) + '\\n');
switch (mode) {
  case 'ok': process.stderr.write('note: no [workspace] mapping is configured\\n'); out({ status: 'applied' }); break;
  case 'envelope':
    process.stderr.write('answer: recorded for wi_1 step build\\nsecond context line\\n');
    process.stderr.write(JSON.stringify({ code: 'DAEMON-409', detail: 'wake failed', extra: { reason: 'WAKE_TIMEOUT', job: 'wi_1' } }) + '\\n');
    process.exit(1);
  case 'echo':
    process.stderr.write('saw ' + stdin.trim() + '\\n' + JSON.stringify({ code: 'DAEMON-409', detail: 'rejected ' + stdin.trim() }) + '\\n');
    process.exit(1);
  case 'usage': process.stderr.write('pf: cell: unknown action "rotate-key" (list|add|update|repair|remove|cleanup)\\n'); process.exit(1);
  case 'report': out({ ok: false, lanes: [] }); process.exit(1);
  case 'garbage': process.stdout.write('not json'); break;
  case 'silent': process.exit(2);
  case 'hang': setTimeout(() => {}, 60_000); break;
  case 'killed': process.kill(process.pid, 'SIGKILL'); break;
  case 'slow':
    // Marks its start and end in one shared log (O_APPEND writes of one short line do not interleave).
    appendFileSync(join(dirname(process.argv[1]), 'overlap.log'), '+\\n');
    setTimeout(() => { appendFileSync(join(dirname(process.argv[1]), 'overlap.log'), '-\\n'); out({ ok: true }); }, 300);
    break;
}
`;

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-run-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'pf');
  await writeFile(bin, script, { mode: 0o700 });
  const runs = async () => (await readFile(join(dir, 'runs.jsonl'), 'utf8')).trim().split('\n')
    .map(line => JSON.parse(line) as { argv: string[]; env: string[]; stdin: string });
  return { dir, bin, runs };
}

test('a success parses stdout only; refusals carry the envelope code, detail, extra and the context printed before it', async t => {
  const { dir, bin } = await fixture(t);
  assert.deepEqual(await runPf(bin, ['ok'], { cwd: dir }), { kind: 'json', value: { status: 'applied' } });
  assert.deepEqual(await runPf(bin, ['envelope'], { cwd: dir }), { kind: 'refused', code: 'DAEMON-409', detail: 'wake failed', exit: 1,
    context: 'answer: recorded for wi_1 step build\nsecond context line', extra: { reason: 'WAKE_TIMEOUT', job: 'wi_1' } });
  const usage = await runPf(bin, ['usage'], { cwd: dir });
  assert.deepEqual(usage, { kind: 'refused', detail: 'cell: unknown action "rotate-key" (list|add|update|repair|remove|cleanup)', exit: 1 });
  assert.deepEqual(await runPf(bin, ['report'], { cwd: dir }), { kind: 'refused', detail: 'pf 以状态 1 退出。', exit: 1, value: { ok: false, lanes: [] } });
  assert.deepEqual(await runPf(bin, ['garbage'], { cwd: dir }), { kind: 'refused', detail: 'pf 返回了无法解析的输出。', exit: 0 });
  assert.deepEqual(await runPf(bin, ['silent'], { cwd: dir }), { kind: 'refused', detail: 'pf 以状态 2 退出。', exit: 2 });
});

test('a secret travels on stdin only, the child sees only the pf environment, and echoes of the secret are redacted', async t => {
  const { dir, bin, runs } = await fixture(t);
  const saved = process.env.PF_STATION_PASSWORD;
  process.env.PF_STATION_PASSWORD = 'station-secret';
  t.after(() => {
    if (saved === undefined) delete process.env.PF_STATION_PASSWORD;
    else process.env.PF_STATION_PASSWORD = saved;
  });
  const result = await runPf(bin, ['echo'], { cwd: dir, stdin: 'fixture-token-value\n', secret: 'fixture-token-value' });
  assert.deepEqual(result, { kind: 'refused', code: 'DAEMON-409', detail: 'rejected [redacted]', exit: 1, context: 'saw [redacted]' });
  const [run] = await runs();
  assert.equal(run.stdin, 'fixture-token-value\n');
  assert.deepEqual(run.argv, ['echo']);
  assert.ok(run.env.every(key => ['PATH', 'HOME', 'XDG_CONFIG_HOME', 'POLYFORGE_DATA_DIR', 'PF_DAEMON_SOCKET'].includes(key)), run.env.join(','));
  // Without stdin the child still gets EOF instead of waiting on a terminal.
  assert.equal((await runPf(bin, ['ok'], { cwd: dir })).kind, 'json');
  assert.equal((await runs())[1].stdin, '');
});

test('timeouts have no exit status, a missing executable is missing and a missing cwd is not mistaken for it', async t => {
  const { dir, bin } = await fixture(t);
  assert.deepEqual(await runPf(bin, ['hang'], { cwd: dir, timeoutMs: 300 }), { kind: 'refused', detail: 'pf 未在时限内返回。', exit: null, timedOut: true });
  // Killed from outside (the OOM killer): no exit status either, and the signal is the cause, not unreadable output.
  assert.deepEqual(await runPf(bin, ['killed'], { cwd: dir }), { kind: 'refused', detail: 'pf 被信号 SIGKILL 结束。', exit: null });
  assert.deepEqual(await runPf(join(dir, 'absent'), ['ok'], { cwd: dir }), { kind: 'missing' });
  assert.deepEqual(await runPf(bin, ['ok'], { cwd: join(dir, 'gone') }), { kind: 'refused', detail: 'pf 的工作目录不存在。', exit: null });
  await mkdir(join(dir, 'gone'));
  assert.equal((await runPf(bin, ['ok'], { cwd: join(dir, 'gone') })).kind, 'json');
});

test('ordinary stdin is never redacted: a one-letter body leaves pf\'s echoed text intact', async t => {
  const { dir, bin } = await fixture(t);
  const result = await runPf(bin, ['echo'], { cwd: dir, stdin: 'c\n' });
  assert.equal(result.kind, 'refused');
  assert.ok(result.kind === 'refused' && !result.detail.includes('[redacted]'), JSON.stringify(result));
  assert.ok(result.kind === 'refused' && !(result.context ?? '').includes('[redacted]'), JSON.stringify(result));
});

test('at most pfConcurrency pf processes run at once service-wide; the calls beyond wait their turn instead of failing', async t => {
  const { dir, bin } = await fixture(t);
  assert.equal(pfConcurrency, 8);
  const calls = 3 * pfConcurrency;
  const results = await Promise.all(Array.from({ length: calls }, () => runPf(bin, ['slow'], { cwd: dir, timeoutMs: 20_000 })));
  assert.deepEqual(results, Array.from({ length: calls }, () => ({ kind: 'json', value: { ok: true } })));
  let current = 0;
  let peak = 0;
  for (const mark of (await readFile(join(dir, 'overlap.log'), 'utf8')).trim().split('\n')) {
    current += mark === '+' ? 1 : -1;
    peak = Math.max(peak, current);
  }
  assert.equal(current, 0);
  assert.equal(peak, pfConcurrency);
});

test('a queued call leaves the queue when its signal aborts: it never runs, and the calls behind it keep their order', async t => {
  const { dir, bin, runs } = await fixture(t);
  // Every slot busy for about a second (the hanging calls are killed at their time limit).
  const busy = Array.from({ length: pfConcurrency }, () => runPf(bin, ['hang'], { cwd: dir, timeoutMs: 1000 }));
  const gone = new AbortController();
  const started = performance.now();
  const dropped = runPf(bin, ['ok', 'dropped'], { cwd: dir, signal: gone.signal });
  const kept = runPf(bin, ['ok', 'kept'], { cwd: dir, signal: new AbortController().signal });
  setTimeout(() => gone.abort(), 100);
  await assert.rejects(dropped, { name: 'AbortError' });
  assert.ok(performance.now() - started < 800, 'the aborted call left the queue at once, not when a slot freed');
  // Aborted before it asked: it is not queued at all.
  await assert.rejects(runPf(bin, ['ok', 'late'], { cwd: dir, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.deepEqual(await kept, { kind: 'json', value: { status: 'applied' } });
  await Promise.all(busy);
  assert.deepEqual((await runs()).filter(run => run.argv[0] === 'ok').map(run => run.argv[1]), ['kept']);
});

test('an abort after pf started does not stop it: its outcome is reported as usual', async t => {
  const { dir, bin } = await fixture(t);
  const abort = new AbortController();
  const pending = runPf(bin, ['slow'], { cwd: dir, timeoutMs: 5000, signal: abort.signal });
  setTimeout(() => abort.abort(), 100);
  assert.deepEqual(await pending, { kind: 'json', value: { ok: true } });
});

test('requestAborted: aborted when the client goes before the answer, never after a finished one', async t => {
  const signals: AbortSignal[] = [];
  const server = createServer((req, res) => {
    signals.push(requestAborted(res));
    if (req.url === '/answer') res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => request({ host: '127.0.0.1', port, path: '/answer' }, res => {
    res.resume();
    res.on('end', resolve);
  }).on('error', reject).end());
  const left = request({ host: '127.0.0.1', port, path: '/hang' });
  left.on('error', () => {});
  left.end();
  while (signals.length < 2) await new Promise(resolve => setTimeout(resolve, 10));
  left.destroy();
  await once(signals[1], 'abort');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, true);
});
