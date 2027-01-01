import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createEventStore } from '../src/events.ts';
import { createAutomationRunner } from '../src/runner.ts';
import { createAutomations } from '../src/service.ts';

const automationIndexUrl = fileURLToPath(new URL('../index.ts', import.meta.url));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, timeoutMs = 15_000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(stepMs);
  }
  throw new Error('Timed out waiting for condition');
}

function writeHostRunner(dir: string): string {
  const runnerFile = join(dir, 'host-runner.mjs');
  writeFileSync(runnerFile, `
import { createServer } from 'node:net';
import { createEventStore, createAutomations } from ${JSON.stringify(automationIndexUrl)};

const state = process.argv[2];
const socketPath = process.argv[3];
const pfDir = process.argv[4];
const emitListener = process.argv[5] === 'listen';

const events = createEventStore(state, {
  listenersFor: emitListener ? () => [{ listenerId: 'lst_1', agentId: 'review' }] : () => [],
});
const automations = createAutomations({
  state,
  events,
  tickIntervalMs: 100,
});

const server = createServer(conn => {
  const chunks = [];
  conn.on('data', c => chunks.push(c));
  conn.on('end', () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const meta = body.runId ? automations.resolveRun(body.runId) : undefined;
      if (body.runId && !meta) {
        conn.end('409\\n');
        return;
      }
      events.send({
        topic: body.topic,
        id: body.id,
        title: body.title,
        ...(body.data !== undefined && { data: body.data }),
        mode: meta?.trial ? 'trial' : 'live',
        source: 'automation',
        ...(meta?.automationId && { automationId: meta.automationId }),
        ...(body.runId && { runId: body.runId }),
      });
      conn.end('200\\n');
    } catch {
      conn.end('400\\n');
    }
  });
});

await new Promise(resolve => server.listen(socketPath, resolve));
await automations.start({ socket: socketPath, configDir: state, pfDir });

process.on('SIGTERM', async () => {
  await automations.stop();
  server.close(() => process.exit(0));
});
`);
  return runnerFile;
}

function makeFakePf(dir: string) {
  const script = join(dir, 'pf');
  writeFileSync(script, `#!/usr/bin/env node
import { createConnection } from 'node:net';
const args = process.argv.slice(2);
if (args[0] !== 'event' || args[1] !== 'send') process.exit(2);
let topic, id, title, data;
for (let i = 2; i < args.length; i++) {
  if (args[i] === '--topic') topic = args[++i];
  else if (args[i] === '--id') id = args[++i];
  else if (args[i] === '--title') title = args[++i];
  else if (args[i] === '--data') data = JSON.parse(args[++i]);
}
const payload = JSON.stringify({
  topic, id, title, ...(data !== undefined && { data }),
  runId: process.env.PF_AUTOMATION_RUN || '',
}) + '\\n';
const conn = createConnection(process.env.PF_DAEMON_SOCKET);
let reply = '';
conn.on('data', chunk => { reply += chunk.toString('utf8'); });
conn.on('end', () => process.exit(reply.trim() === '200' ? 0 : 1));
conn.on('error', () => process.exit(1));
conn.end(payload);
`, { mode: 0o755 });
}

function spawnHost(runnerFile: string, state: string, socketPath: string, pfDir: string, listen = false): ChildProcess {
  return spawn(
    process.execPath,
    ['--conditions=source', '--disable-warning=ExperimentalWarning', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', runnerFile, state, socketPath, pfDir, listen ? 'listen' : 'none'],
    { stdio: 'pipe' },
  );
}

async function seedContinuous(state: string, slug: string, pidFile: string) {
  const events = createEventStore(state);
  const svc = createAutomations({ state, events });
  const opened = await svc.change({ kind: 'user' }, { action: 'draft' });
  const id = opened.saved!;
  const script = [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "const sleeper = spawn('sleep', ['300'], { stdio: 'ignore' });",
    `writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ scriptPid: process.pid, sleepPid: sleeper.pid, runId: process.env.PF_AUTOMATION_RUN }));`,
    "setInterval(() => {}, 10_000);",
  ].join('\n');
  await svc.change({ kind: 'user' }, {
    action: 'draft-change',
    id,
    slug,
    name: slug,
    schedule: { kind: 'continuous' },
    topics: [],
    script,
  });
  await svc.change({ kind: 'user' }, { action: 'draft-save', id });
  await svc.change({ kind: 'user' }, { action: 'enable', id: slug });
}

test('killing a host with kill -9 cleans its orphaned continuous script and sleep child on restart without touching another host, and clean stop is not a failure', { timeout: 30_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'automation-kill9-'));
  const children: ChildProcess[] = [];
  const cleanupPids: number[] = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch {}
      }
    }
    await sleep(200);
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    for (const pid of cleanupPids) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  });

  const runnerFile = writeHostRunner(root);
  const pfDir = join(root, 'bin');
  const stateA = join(root, 'state-a');
  const stateB = join(root, 'state-b');
  mkdirSync(pfDir, { recursive: true });
  mkdirSync(stateA, { recursive: true });
  mkdirSync(stateB, { recursive: true });
  makeFakePf(pfDir);

  const pidFileA = join(root, 'pids-a.json');
  const pidFileB = join(root, 'pids-b.json');
  await seedContinuous(stateA, 'watch-a', pidFileA);
  await seedContinuous(stateB, 'watch-b', pidFileB);

  const sockA1 = join(root, 'a1.sock');
  const sockB = join(root, 'b.sock');
  const hostA1 = spawnHost(runnerFile, stateA, sockA1, pfDir);
  const hostB = spawnHost(runnerFile, stateB, sockB, pfDir);
  children.push(hostA1, hostB);

  await waitFor(() => existsSync(pidFileA) && existsSync(pidFileB));
  const beforeA = JSON.parse(readFileSync(pidFileA, 'utf8')) as { scriptPid: number; sleepPid: number; runId: string };
  const beforeB = JSON.parse(readFileSync(pidFileB, 'utf8')) as { scriptPid: number; sleepPid: number; runId: string };
  cleanupPids.push(beforeA.scriptPid, beforeA.sleepPid, beforeB.scriptPid, beforeB.sleepPid);

  assert.equal(pidAlive(beforeA.scriptPid), true);
  assert.equal(pidAlive(beforeA.sleepPid), true);
  assert.equal(pidAlive(beforeB.scriptPid), true);
  assert.equal(pidAlive(beforeB.sleepPid), true);

  const hostA1Exit = new Promise<void>(resolve => hostA1.once('exit', () => resolve()));
  process.kill(hostA1.pid!, 'SIGKILL');
  await hostA1Exit;

  assert.equal(pidAlive(beforeA.scriptPid), true);
  assert.equal(pidAlive(beforeA.sleepPid), true);

  rmSync(pidFileA, { force: true });
  const sockA2 = join(root, 'a2.sock');
  const hostA2 = spawnHost(runnerFile, stateA, sockA2, pfDir);
  children.push(hostA2);

  await waitFor(() => existsSync(pidFileA));
  const afterA = JSON.parse(readFileSync(pidFileA, 'utf8')) as { scriptPid: number; sleepPid: number; runId: string };
  cleanupPids.push(afterA.scriptPid, afterA.sleepPid);

  assert.notEqual(afterA.scriptPid, beforeA.scriptPid);
  assert.notEqual(afterA.sleepPid, beforeA.sleepPid);
  assert.equal(pidAlive(beforeA.scriptPid), false);
  assert.equal(pidAlive(beforeA.sleepPid), false);
  assert.equal(pidAlive(afterA.scriptPid), true);
  assert.equal(pidAlive(afterA.sleepPid), true);

  assert.equal(pidAlive(beforeB.scriptPid), true);
  assert.equal(pidAlive(beforeB.sleepPid), true);

  const hostA2Exit = new Promise<number | null>(resolve => hostA2.once('exit', code => resolve(code)));
  hostA2.kill('SIGTERM');
  assert.equal(await hostA2Exit, 0);

  assert.equal(pidAlive(afterA.scriptPid), false);
  assert.equal(pidAlive(afterA.sleepPid), false);

  const hostBExit = new Promise<number | null>(resolve => hostB.once('exit', code => resolve(code)));
  hostB.kill('SIGTERM');
  assert.equal(await hostBExit, 0);

  const reloadedA = createAutomations({ state: stateA, events: createEventStore(stateA) });
  const detailA = reloadedA.detail('watch-a');
  assert.equal(detailA.automation?.consecutiveFailures, undefined);
  assert.ok(detailA.runs.some(r => r.id === beforeA.runId && r.status === 'restarted' && r.reason === '主机重启'));
  assert.ok(detailA.runs.some(r => r.id === afterA.runId && r.status === 'stopped' && r.reason === '主机停止'));
});

test('event persisted by a running script survives kill -9 of the host and is not duplicated on restart', { timeout: 30_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'automation-event-kill9-'));
  const children: ChildProcess[] = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  const runnerFile = writeHostRunner(root);
  const pfDir = join(root, 'bin');
  const stateC = join(root, 'state-c');
  mkdirSync(pfDir, { recursive: true });
  mkdirSync(stateC, { recursive: true });
  makeFakePf(pfDir);

  const sentFlag = join(root, 'sent.flag');
  const seedEvents = createEventStore(stateC);
  const seedSvc = createAutomations({ state: stateC, events: seedEvents });
  const opened = await seedSvc.change({ kind: 'user' }, { action: 'draft' });
  const draftId = opened.saved!;
  const script = [
    "import { execFileSync } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "execFileSync('pf', ['event', 'send', '--topic', 'github.review', '--id', 'pr-kill9', '--title', 'PR before crash']);",
    `writeFileSync(${JSON.stringify(sentFlag)}, '1');`,
    "setInterval(() => {}, 10_000);",
  ].join('\n');
  await seedSvc.change({ kind: 'user' }, {
    action: 'draft-change',
    id: draftId,
    slug: 'pr-emitter',
    name: 'pr-emitter',
    schedule: { kind: 'continuous' },
    topics: ['github.review'],
    script,
  });
  await seedSvc.change({ kind: 'user' }, { action: 'draft-save', id: draftId });
  await seedSvc.change({ kind: 'user' }, { action: 'enable', id: 'pr-emitter' });

  const host1 = spawnHost(runnerFile, stateC, join(root, 'c1.sock'), pfDir, true);
  children.push(host1);
  await waitFor(() => existsSync(sentFlag));

  const exit1 = new Promise<void>(resolve => host1.once('exit', () => resolve()));
  process.kill(host1.pid!, 'SIGKILL');
  await exit1;

  rmSync(sentFlag, { force: true });
  const host2 = spawnHost(runnerFile, stateC, join(root, 'c2.sock'), pfDir, true);
  children.push(host2);
  await waitFor(() => existsSync(sentFlag));

  const exit2 = new Promise<number | null>(resolve => host2.once('exit', code => resolve(code)));
  host2.kill('SIGTERM');
  assert.equal(await exit2, 0);

  const reloaded = createEventStore(stateC);
  const all = reloaded.list({ topic: 'github.review' });
  assert.equal(all.length, 1);
  assert.equal(all[0]?.id, 'pr-kill9');
  assert.equal(all[0]?.automationId, 'pr-emitter');
  assert.equal(all[0]?.deliveries.length, 1);
  assert.equal(all[0]?.deliveries[0]?.status, 'pending');
});

test('cleanupOrphans does not kill an unrelated process reusing a saved pgid and removes crashed trial temp directories', { timeout: 20_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'automation-pgid-reuse-'));
  const state = join(root, 'state');
  const trialTempDir = join(root, 'crashed-trial-dir');
  mkdirSync(state, { recursive: true });
  mkdirSync(trialTempDir, { recursive: true });
  writeFileSync(join(trialTempDir, 'main.ts'), 'console.log(1);');

  const bystander = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  const stray = spawn('sleep', ['300'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, PF_AUTOMATION_RUN: 'arun_recycled' },
  });
  t.after(() => {
    for (const child of [bystander, stray]) {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  assert.equal(pidAlive(bystander.pid!), true);
  assert.equal(pidAlive(stray.pid!), true);

  writeFileSync(join(state, 'automation-running.json'), JSON.stringify({
    arun_recycled: {
      runId: 'arun_recycled',
      automationId: 'a1',
      trial: false,
      pid: bystander.pid!,
      pgid: bystander.pid!,
      startedAt: Date.now() - 5_000,
      logFile: join(state, 'missing.log'),
    },
    atrial_crashed: {
      runId: 'atrial_crashed',
      draftId: 'd1',
      trial: true,
      pid: 999_999,
      pgid: 999_999,
      startedAt: Date.now() - 5_000,
      logFile: join(trialTempDir, 'trial.log'),
      tempDir: trialTempDir,
    },
  }));

  const runner = createAutomationRunner({ state, events: createEventStore(state) });
  await runner.cleanupOrphans();

  assert.equal(pidAlive(stray.pid!), false);
  assert.equal(pidAlive(bystander.pid!), true);
  assert.equal(existsSync(trialTempDir), false);
});

test('once automation interrupted mid-run by kill -9 is marked restarted and never runs again or records missed', { timeout: 30_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'automation-once-kill9-'));
  const children: ChildProcess[] = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  const runnerFile = writeHostRunner(root);
  const pfDir = join(root, 'bin');
  const state = join(root, 'state');
  mkdirSync(pfDir, { recursive: true });
  mkdirSync(state, { recursive: true });
  makeFakePf(pfDir);

  const countFile = join(root, 'once-runs.log');
  const now = Date.now();
  const dueDate = new Date(now - 2_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const at = `${dueDate.getUTCFullYear()}-${pad(dueDate.getUTCMonth() + 1)}-${pad(dueDate.getUTCDate())} ${pad(dueDate.getUTCHours())}:${pad(dueDate.getUTCMinutes())}`;

  const seed = createAutomations({ state, events: createEventStore(state) });
  const opened = await seed.change({ kind: 'user' }, { action: 'draft' });
  const id = opened.saved!;
  await seed.change({ kind: 'user' }, {
    action: 'draft-change',
    id,
    slug: 'once-crash',
    name: 'once-crash',
    schedule: { kind: 'once', at, zone: 'UTC' },
    topics: [],
    script: `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(countFile)}, 'ran\\n'); setInterval(() => {}, 10_000);`,
  });
  await seed.change({ kind: 'user' }, { action: 'draft-save', id });
  await seed.change({ kind: 'user' }, { action: 'enable', id: 'once-crash' });

  const host1 = spawnHost(runnerFile, state, join(root, 'o1.sock'), pfDir);
  children.push(host1);
  await waitFor(() => existsSync(countFile));

  const exit1 = new Promise<void>(resolve => host1.once('exit', () => resolve()));
  process.kill(host1.pid!, 'SIGKILL');
  await exit1;

  const restarted = createAutomations({
    state,
    events: createEventStore(state),
    now: () => now + 10 * 60_000,
    tickIntervalMs: 60_000,
  });
  t.after(() => restarted.stop());
  await restarted.start({ socket: join(root, 'o2.sock'), configDir: state, pfDir });
  await restarted.tick(now + 11 * 60_000);

  const detail = restarted.detail('once-crash');
  assert.equal(detail.automation?.enabled, false);
  assert.equal(detail.automation?.nextAt, undefined);
  assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 1);
  assert.ok(detail.runs.some(r => r.status === 'restarted' && r.reason === '主机重启'));
  assert.equal(detail.runs.some(r => r.status === 'missed'), false);
});
