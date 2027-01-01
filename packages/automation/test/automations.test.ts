import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  AUTOMATION_RUN_ENV,
  automationAuthoringId,
  type AutomationChange,
  type AutomationSchedule,
} from '@polyforge/contract';
import { createDraftChats, SessionStore } from '@polyforge/session/host';
import { AUTOMATION_DRAFT_RULES } from '../src/drafts.ts';
import { createEventStore } from '../src/events.ts';
import { createAutomations, type AutomationNotice } from '../src/service.ts';
import { makeFakePf, waitFor } from './helpers.ts';

const owner = { kind: 'user' } as const;

async function setupWorld(t: TestContext, opts: {
  initialNow?: number;
  continuousBackoffBaseMs?: number;
  continuousStableMs?: number;
  continuousLogLimitBytes?: number;
  trialTimeoutMs?: number;
  continuousTrialTimeoutMs?: number;
  baseEnv?: Record<string, string | undefined>;
  secrets?: string[];
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'automation-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const binDir = join(root, 'bin');
  const socketPath = join(root, 'daemon.sock');
  mkdirSync(state, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  makeFakePf(binDir);

  let clock = opts.initialNow ?? Date.UTC(2027, 0, 1, 10, 0, 0);
  const now = () => clock;
  const setNow = (ms: number) => { clock = ms; };
  const notices: AutomationNotice[] = [];
  const store = new SessionStore(state);
  const events = createEventStore(state, { now });

  let service!: ReturnType<typeof createAutomations<typeof owner>>;

  const sockServer = createServer(conn => {
    const chunks: Buffer[] = [];
    conn.on('data', chunk => chunks.push(chunk));
    conn.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const meta = body.runId ? service.resolveRun(body.runId) : undefined;
        if (body.runId && !meta) {
          conn.end('409\n');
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
        conn.end('200\n');
      } catch {
        conn.end('400\n');
      }
    });
  });
  await new Promise<void>(resolve => sockServer.listen(socketPath, resolve));
  t.after(() => new Promise<void>(resolve => sockServer.close(() => resolve())));

  function makeService() {
    return createAutomations<typeof owner>({
      state,
      events,
      draftChats: spec => createDraftChats<typeof owner>({
        store,
        start: async agent => ({
          harness: 'pi',
          start: { public: false, agent: { id: agent.id, name: agent.name, prompt: agent.prompt } },
        }),
        archive: async (_p, id) => {
          const s = store.sessions.get(id);
          if (s) store.update(s, { archived: true });
        },
        restore: async (_p, id) => {
          const s = store.sessions.get(id);
          if (s) store.update(s, { archived: false });
        },
        erase: async (_p, id) => {
          store.sessions.delete(id);
        },
        ...spec,
      }),
      notify: notice => notices.push(notice),
      now,
      env: opts.baseEnv ?? { PATH: process.env.PATH, HOME: root, PF_STATION_PASSWORD: 'secret-password', UNLISTED_VAR: 'nope' },
      secrets: opts.secrets ?? ['secret-password'],
      timing: {
        tickMs: 60_000,
        backoffBaseMs: opts.continuousBackoffBaseMs ?? 120,
        stableMs: opts.continuousStableMs ?? 5_000,
        ...(opts.continuousLogLimitBytes !== undefined && { logLimitBytes: opts.continuousLogLimitBytes }),
        ...(opts.trialTimeoutMs !== undefined && { trialTimeoutMs: opts.trialTimeoutMs }),
        ...(opts.continuousTrialTimeoutMs !== undefined && { continuousTrialTimeoutMs: opts.continuousTrialTimeoutMs }),
      },
    });
  }

  service = makeService();
  t.after(async () => {
    await service.stop();
  });

  async function boot() {
    await service.start({ socket: socketPath, configDir: root, pfDir: binDir });
  }

  async function createSaved(spec: {
    slug: string;
    name?: string;
    note?: string;
    script: string;
    schedule: AutomationSchedule;
    topics?: string[];
    timeoutMinutes?: number;
  }) {
    const opened = await service.change(owner, { action: 'draft' });
    const draftId = opened.saved!;
    await service.change(owner, {
      action: 'draft-change',
      id: draftId,
      slug: spec.slug,
      name: spec.name ?? spec.slug,
      note: spec.note ?? '',
      script: spec.script,
      schedule: spec.schedule,
      topics: spec.topics ?? [],
      ...(spec.timeoutMinutes !== undefined && { timeoutMinutes: spec.timeoutMinutes }),
    });
    return service.change(owner, { action: 'draft-save', id: draftId });
  }

  return {
    root,
    state,
    binDir,
    store,
    events,
    notices,
    now,
    setNow,
    boot,
    createSaved,
    get service() { return service; },
    async restart() {
      await service.stop();
      service = makeService();
      await boot();
    },
    act: (input: AutomationChange) => service.change(owner, input),
  };
}

test('script without events runs TypeScript enum on schedule, keeps data dir, caps history at 20, and exposes run output', async t => {
  const w = await setupWorld(t);
  await w.boot();

  await w.createSaved({
    slug: 'disk-check',
    name: '磁盘巡检',
    schedule: { kind: 'repeat', everyMinutes: 1 },
    topics: [],
    script: [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      'enum Level { Ok = "OK" }',
      'let count = 0;',
      "try { count = Number(readFileSync('./data/count.txt', 'utf8')); } catch {}",
      "writeFileSync('./data/count.txt', String(count + 1));",
      'console.log(`check:${Level.Ok}:run=${count + 1}`);',
    ].join('\n'),
  });

  await w.act({ action: 'enable', id: 'disk-check' });
  const before = w.service.read().automations.find(a => a.id === 'disk-check')!;
  assert.equal(before.enabled, true);
  assert.equal(before.nextAt, Date.UTC(2027, 0, 1, 10, 1, 0));

  for (let i = 1; i <= 22; i++) {
    w.setNow(Date.UTC(2027, 0, 1, 10, i, 2));
    await w.service.tick();
    await waitFor(() => {
      const top = w.service.detail('disk-check').runs[0];
      return top?.status === 'ok' && (top.outputTail ?? '').includes(`run=${i}`);
    });
  }

  const runs = w.service.detail('disk-check').runs;
  assert.equal(runs.length, 20);
  assert.match(runs[0]!.outputTail ?? '', /check:OK:run=22/);
  assert.equal(w.events.list().length, 0);

  const output = w.service.readRun('disk-check', runs[0]!.id);
  assert.match(output.output, /check:OK:run=22/);
  assert.equal(readFileSync(join(w.state, 'automations', 'disk-check', 'data', 'count.txt'), 'utf8'), '22');
  assert.equal(readdirSync(join(w.state, 'automation-runs', 'disk-check')).length, 20);
});

test('all three schedule kinds run, overlapping repeat skips with reason, once runs once, and 10 minute outage handles missed correctly', async t => {
  const w = await setupWorld(t);
  await w.boot();

  await w.createSaved({
    slug: 'slow-repeat',
    schedule: { kind: 'repeat', everyMinutes: 1 },
    script: 'await new Promise(r => setTimeout(r, 600)); console.log("done");',
  });
  await w.act({ action: 'enable', id: 'slow-repeat' });
  w.setNow(Date.UTC(2027, 0, 1, 10, 1, 0));
  await w.service.tick();
  await waitFor(() => w.service.detail('slow-repeat').automation?.running === true);

  w.setNow(Date.UTC(2027, 0, 1, 10, 2, 0));
  await w.service.tick();
  const afterSkip = w.service.detail('slow-repeat').runs;
  assert.ok(afterSkip.some(r => r.status === 'skipped' && r.reason === '上一次运行尚未结束'));
  await waitFor(() => w.service.detail('slow-repeat').automation?.running === false);

  await w.createSaved({
    slug: 'one-shot',
    schedule: { kind: 'once', at: '2027-01-01 10:05', zone: 'UTC' },
    script: 'console.log("once-ran");',
  });
  await w.act({ action: 'enable', id: 'one-shot' });
  w.setNow(Date.UTC(2027, 0, 1, 10, 5, 10));
  await w.service.tick();
  await waitFor(() => w.service.detail('one-shot').runs.some(r => r.status === 'ok'));
  const onceAfter = w.service.detail('one-shot').automation!;
  assert.equal(onceAfter.enabled, false);
  assert.equal(onceAfter.nextAt, undefined);

  w.setNow(Date.UTC(2027, 0, 1, 10, 6, 0));
  await w.service.tick();
  assert.equal(w.service.detail('one-shot').runs.length, 1);

  await w.createSaved({
    slug: 'steady-daemon',
    schedule: { kind: 'continuous' },
    script: 'console.log("alive"); setInterval(() => {}, 10_000);',
  });
  await w.act({ action: 'enable', id: 'steady-daemon' });
  await waitFor(() => w.service.detail('steady-daemon').automation?.running === true);
  await w.act({ action: 'disable', id: 'steady-daemon' });
  await waitFor(() => w.service.detail('steady-daemon').automation?.running === false);

  await w.createSaved({
    slug: 'min-outage',
    schedule: { kind: 'repeat', everyMinutes: 1 },
    script: 'console.log("min-tick");',
  });
  await w.createSaved({
    slug: 'once-outage',
    schedule: { kind: 'once', at: '2027-01-01 10:08', zone: 'UTC' },
    script: 'console.log("should-not-run");',
  });
  await w.act({ action: 'enable', id: 'min-outage' });
  await w.act({ action: 'enable', id: 'once-outage' });

  w.setNow(Date.UTC(2027, 0, 1, 10, 18, 15));
  await w.restart();

  const minDetail = w.service.detail('min-outage');
  assert.equal(minDetail.runs.length, 0);
  assert.equal(minDetail.automation?.nextAt, Date.UTC(2027, 0, 1, 10, 19, 0));

  const onceDetail = w.service.detail('once-outage');
  assert.equal(onceDetail.automation?.enabled, false);
  assert.equal(onceDetail.automation?.nextAt, undefined);
  assert.equal(onceDetail.runs.length, 1);
  assert.equal(onceDetail.runs[0]?.status, 'missed');
  assert.equal(onceDetail.runs[0]?.reason, '那时主机关着');
});

test('trials repeat cleanly without live side effects, enable and enabled draft-save ask skip vs send, and dropping draft leaves events unseen', async t => {
  const w = await setupWorld(t);
  await w.boot();

  const emitScript = (ids: string[]) => [
    "import { execFileSync } from 'node:child_process';",
    ...ids.map(id => `execFileSync('pf', ['event', 'send', '--topic', 'github.review', '--id', ${JSON.stringify(id)}, '--title', ${JSON.stringify(`PR ${id}`)}]);`),
  ].join('\n');

  const opened1 = await w.act({ action: 'draft' });
  const d1 = opened1.saved!;
  await w.act({
    action: 'draft-change',
    id: d1,
    slug: 'pr-skip',
    name: '跳过已有',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    topics: ['github.review'],
    script: emitScript(['pr-1', 'pr-2']),
  });

  await w.act({ action: 'trial', id: d1 });
  await waitFor(() => w.service.detail(d1).draft?.trial?.status === 'ok');
  const trial1 = w.service.detail(d1).draft!.trial!;
  assert.deepEqual(trial1.events.map(e => [e.id, e.seen]), [['pr-1', false], ['pr-2', false]]);
  assert.equal(w.events.list().length, 0);

  await w.act({ action: 'trial', id: d1 });
  await waitFor(() => {
    const cur = w.service.detail(d1).draft?.trial;
    return cur?.runId !== trial1.runId && cur?.status === 'ok';
  });
  const trial2 = w.service.detail(d1).draft!.trial!;
  assert.deepEqual(trial2.events.map(e => [e.id, e.seen]), [['pr-1', false], ['pr-2', false]]);
  assert.equal(w.events.list().length, 0);

  await w.act({ action: 'draft-save', id: d1 });
  assert.equal(w.service.detail('pr-skip').pendingEvents.length, 2);
  await assert.rejects(w.act({ action: 'enable', id: 'pr-skip' }), (err: { httpStatus?: number; extra?: { text: string } }) => {
    assert.equal(err.httpStatus, 409);
    const extra = JSON.parse(err.extra!.text);
    assert.equal(extra.reason, 'existing-events');
    assert.equal(extra.count, 2);
    return true;
  });

  await w.act({ action: 'enable', id: 'pr-skip', existing: 'skip' });
  assert.equal(w.events.isSeen('github.review', 'pr-1'), true);
  assert.equal(w.events.isSeen('github.review', 'pr-2'), true);
  assert.equal(w.events.list().length, 0);

  await w.act({ action: 'draft', id: 'pr-skip' });
  await w.act({ action: 'draft-change', id: 'pr-skip', script: emitScript(['pr-1', 'pr-6']) });
  await w.act({ action: 'trial', id: 'pr-skip' });
  await waitFor(() => w.service.detail('pr-skip').draft?.trial?.status === 'ok');
  assert.deepEqual(w.service.detail('pr-skip').draft!.trial!.events.map(e => [e.id, e.seen]), [['pr-1', true], ['pr-6', false]]);
  await assert.rejects(w.act({ action: 'draft-save', id: 'pr-skip' }), (err: { httpStatus?: number; extra?: { text: string } }) => {
    assert.equal(err.httpStatus, 409);
    const extra = JSON.parse(err.extra!.text);
    assert.equal(extra.reason, 'existing-events');
    assert.equal(extra.count, 1);
    return true;
  });
  await w.act({ action: 'draft-save', id: 'pr-skip', existing: 'skip' });
  assert.equal(w.events.isSeen('github.review', 'pr-6'), true);
  assert.equal(w.events.list().length, 0);

  const opened2 = await w.act({ action: 'draft' });
  const d2 = opened2.saved!;
  await w.act({
    action: 'draft-change',
    id: d2,
    slug: 'pr-process',
    name: '也处理已有',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    topics: ['github.review'],
    script: emitScript(['pr-3', 'pr-4']),
  });
  await w.act({ action: 'trial', id: d2 });
  await waitFor(() => w.service.detail(d2).draft?.trial?.status === 'ok');
  await w.act({ action: 'draft-save', id: d2 });
  await w.act({ action: 'enable', id: 'pr-process', existing: 'send' });
  assert.deepEqual(w.events.list().map(e => e.id).sort(), ['pr-3', 'pr-4']);

  w.setNow(Date.UTC(2027, 0, 1, 10, 5, 1));
  await w.service.tick();
  await waitFor(() => w.service.detail('pr-process').runs.some(r => r.status === 'ok'));
  assert.deepEqual(w.events.list().map(e => e.id).sort(), ['pr-3', 'pr-4']);

  const opened3 = await w.act({ action: 'draft' });
  const d3 = opened3.saved!;
  await w.act({
    action: 'draft-change',
    id: d3,
    slug: 'pr-drop',
    name: '放弃草稿',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    topics: ['github.review'],
    script: emitScript(['pr-5']),
  });
  await w.act({ action: 'trial', id: d3 });
  await waitFor(() => w.service.detail(d3).draft?.trial?.status === 'ok');
  await w.act({ action: 'draft-drop', id: d3 });
  assert.equal(w.events.isSeen('github.review', 'pr-5'), false);
  const liveAfterDrop = w.events.send({ topic: 'github.review', id: 'pr-5', title: 'PR 5' });
  assert.equal(liveAfterDrop.deduped, false);
});

test('repeat notifies after 3 consecutive failures without disabling, and continuous disables and notifies after 6 failures', async t => {
  const w = await setupWorld(t, { continuousBackoffBaseMs: 30, continuousStableMs: 60_000 });
  await w.boot();

  await w.createSaved({
    slug: 'flaky-repeat',
    name: '易失败重复',
    schedule: { kind: 'repeat', everyMinutes: 1 },
    script: 'console.error("boom"); process.exit(1);',
  });
  await w.act({ action: 'enable', id: 'flaky-repeat' });

  for (let i = 1; i <= 4; i++) {
    w.setNow(Date.UTC(2027, 0, 1, 10, i, 0));
    await w.service.tick();
    await waitFor(() => w.service.detail('flaky-repeat').runs.filter(r => r.status === 'failed').length === i);
  }
  const repeatAuto = w.service.detail('flaky-repeat').automation!;
  assert.equal(repeatAuto.enabled, true);
  assert.equal(repeatAuto.consecutiveFailures, 4);
  assert.equal(w.notices.filter(n => n.automationId === 'flaky-repeat').length, 1);

  await w.createSaved({
    slug: 'broken-daemon',
    name: '持续崩溃',
    schedule: { kind: 'continuous' },
    script: 'console.error("crash"); process.exit(1);',
  });
  await w.act({ action: 'enable', id: 'broken-daemon' });

  await waitFor(() => w.service.detail('broken-daemon').automation?.enabled === false, 15_000);
  const daemonAuto = w.service.detail('broken-daemon').automation!;
  assert.equal(daemonAuto.enabled, false);
  assert.equal(daemonAuto.consecutiveFailures, 6);
  assert.equal(daemonAuto.runs?.filter(r => r.status === 'failed').length, 6);
  assert.equal(w.notices.filter(n => n.automationId === 'broken-daemon').length, 1);
});

test('scripts refuse trials before start, respect env allowlist, enforce trial timeout and stop, rotate continuous logs, and manage versions and editing chats', async t => {
  const w = await setupWorld(t, { continuousLogLimitBytes: 512, trialTimeoutMs: 5_000, continuousTrialTimeoutMs: 30_000 });

  await w.createSaved({
    slug: 'env-audit',
    name: '环境检查',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    script: 'console.log(JSON.stringify(process.env));',
  });

  await assert.rejects(w.act({ action: 'trial', id: 'env-audit' }), { httpStatus: 409, detail: '主机还在启动，稍等再试。' });

  await w.boot();
  await w.act({ action: 'trial', id: 'env-audit' });
  await waitFor(() => w.service.detail('env-audit').automation?.trial?.status === 'ok');
  const envOut = JSON.parse(w.service.detail('env-audit').automation!.trial!.outputTail!.trim());
  assert.ok(envOut[AUTOMATION_RUN_ENV]);
  assert.ok(envOut.PF_DAEMON_SOCKET);
  assert.ok(envOut.POLYFORGE_CONFIG_DIR);
  assert.equal(envOut.PF_STATION_PASSWORD, undefined);
  assert.equal(envOut.UNLISTED_VAR, undefined);
  assert.equal(envOut.PF_WI_ID, undefined);
  assert.equal(envOut.PF_DAEMON_ID, undefined);

  await w.act({ action: 'draft', id: 'env-audit' });
  const chat = await w.service.ensure(owner, 'env-audit');
  assert.equal(w.store.sessions.get(chat.sessionId)?.agent?.id, automationAuthoringId);
  await w.act({ action: 'draft-change', id: 'env-audit', script: 'console.log("v2");' });
  await w.act({ action: 'draft-save', id: 'env-audit' });
  assert.equal(w.store.sessions.get(chat.sessionId)?.archived, true);

  const versions = w.service.versions('env-audit').versions;
  assert.equal(versions.length, 2);
  await w.act({ action: 'use', id: 'env-audit', version: versions[0]!.version });
  assert.match(w.service.detail('env-audit').automation!.script, /process\.env/);

  await w.createSaved({
    slug: 'loud-daemon',
    schedule: { kind: 'continuous' },
    script: 'for (let i = 0; i < 40; i++) console.log("x".repeat(40)); setInterval(() => {}, 10_000);',
  });
  await w.act({ action: 'enable', id: 'loud-daemon' });
  await waitFor(() => {
    const run = w.service.detail('loud-daemon').runs[0];
    if (!run) return false;
    const rotated = join(w.state, 'automation-runs', 'loud-daemon', `${run.id}.log.1`);
    return existsSync(rotated) && statSync(rotated).size > 0;
  }, 10_000);
  await w.act({ action: 'disable', id: 'loud-daemon' });

  await w.createSaved({
    slug: 'slow-trial',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    script: 'setInterval(() => {}, 10_000);',
  });
  await w.act({ action: 'trial', id: 'slow-trial' });
  await waitFor(() => w.service.detail('slow-trial').automation?.trial?.status === 'timeout');

  await w.createSaved({
    slug: 'stop-trial',
    schedule: { kind: 'continuous' },
    script: 'console.log("waiting"); setInterval(() => {}, 10_000);',
  });
  await w.act({ action: 'trial', id: 'stop-trial' });
  await waitFor(() => w.service.detail('stop-trial').automation?.trial?.status === 'running');
  await w.act({ action: 'trial-stop', id: 'stop-trial' });
  await waitFor(() => w.service.detail('stop-trial').automation?.trial?.status === 'stopped');
});

test('a continuous automation that failed shows when it starts again', async t => {
  const w = await setupWorld(t, { continuousBackoffBaseMs: 60_000 });
  await w.boot();
  await w.createSaved({ slug: 'retry-later', schedule: { kind: 'continuous' }, script: 'process.exit(1);' });
  await w.act({ action: 'enable', id: 'retry-later' });

  await waitFor(() => w.service.detail('retry-later').runs[0]?.status === 'failed');
  assert.ok(w.service.detail('retry-later').automation?.nextAt);
});

test('updating script of a running continuous automation marks the previous run stopped instead of stuck running', async t => {
  const w = await setupWorld(t);
  await w.boot();

  await w.createSaved({
    slug: 'hot-swap',
    schedule: { kind: 'continuous' },
    script: 'console.log("v1"); setInterval(() => {}, 10_000);',
  });
  await w.act({ action: 'enable', id: 'hot-swap' });
  await waitFor(() => w.service.detail('hot-swap').automation?.running === true);
  const firstRunId = w.service.detail('hot-swap').runs[0]!.id;

  await w.act({ action: 'draft', id: 'hot-swap' });
  await w.act({ action: 'draft-change', id: 'hot-swap', script: 'console.log("v2"); setInterval(() => {}, 10_000);' });
  await w.act({ action: 'draft-save', id: 'hot-swap' });

  await waitFor(() => {
    const runs = w.service.detail('hot-swap').runs;
    return runs.length >= 2 && runs[0]!.id !== firstRunId && runs[0]!.status === 'running';
  });
  const firstRun = w.service.detail('hot-swap').runs.find(r => r.id === firstRunId);
  assert.equal(firstRun?.status, 'stopped');
  assert.equal(firstRun?.reason, '脚本已更新');
});

test('editing main.ts directly on disk invalidates the previous trial and pending events', async t => {
  const w = await setupWorld(t);
  await w.boot();

  const opened = await w.act({ action: 'draft' });
  const draftId = opened.saved!;
  await w.act({
    action: 'draft-change',
    id: draftId,
    slug: 'ai-edited',
    name: 'AI 直接改脚本',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    topics: ['github.review'],
    script: [
      "import { execFileSync } from 'node:child_process';",
      "execFileSync('pf', ['event', 'send', '--topic', 'github.review', '--id', 'ai-1', '--title', 'PR 1']);",
    ].join('\n'),
  });
  await w.act({ action: 'trial', id: draftId });
  await waitFor(() => w.service.detail(draftId).draft?.trial?.status === 'ok');
  assert.equal(w.service.detail(draftId).pendingEvents.length, 1);

  writeFileSync(join(w.state, 'automation-drafts', draftId, 'main.ts'), 'console.log("rewritten by AI");\n');

  const afterEdit = w.service.detail(draftId);
  assert.equal(afterEdit.draft?.trial, undefined);
  assert.equal(afterEdit.pendingEvents.length, 0);

  await w.act({ action: 'draft-save', id: draftId });
  await w.act({ action: 'enable', id: 'ai-edited' });
  assert.equal(w.service.detail('ai-edited').automation?.enabled, true);
  assert.equal(w.events.isSeen('github.review', 'ai-1'), false);
});

test('disabling while a launch is in flight leaves no orphan process running', async t => {
  const root = mkdtempSync(join(tmpdir(), 'automation-race-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const binDir = join(root, 'bin');
  mkdirSync(state, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  makeFakePf(binDir);
  const dirs = Array.from({ length: 80 }, (_, i) => join(root, `d${i}`));
  for (const d of dirs) mkdirSync(d);

  let clock = Date.UTC(2027, 0, 1, 10, 0, 0);
  const events = createEventStore(state, { now: () => clock });
  const svc = createAutomations<typeof owner>({
    state,
    events,
    now: () => clock,
    env: { PATH: [...dirs, binDir, process.env.PATH ?? ''].join(':'), HOME: root },
    timing: { tickMs: 60_000 },
  });
  t.after(() => svc.stop());
  await svc.start({ socket: join(root, 'unused.sock'), configDir: root });

  const pidFile = join(root, 'race-pid.txt');
  const opened = await svc.change(owner, { action: 'draft' });
  await svc.change(owner, {
    action: 'draft-change',
    id: opened.saved!,
    slug: 'race-disable',
    name: 'race-disable',
    schedule: { kind: 'repeat', everyMinutes: 1 },
    topics: [],
    script: `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 10_000);`,
  });
  await svc.change(owner, { action: 'draft-save', id: opened.saved! });
  await svc.change(owner, { action: 'enable', id: 'race-disable' });

  clock = Date.UTC(2027, 0, 1, 10, 1, 0);
  await Promise.all([
    svc.tick(),
    svc.change(owner, { action: 'disable', id: 'race-disable' }),
  ]);
  await sleep(300);

  assert.equal(svc.detail('race-disable').automation?.enabled, false);
  assert.equal(svc.detail('race-disable').automation?.running, false);
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8'));
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch {}
    if (alive) {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
    }
    assert.equal(alive, false);
  }
});

test('once automation stopped mid-run by host stop does not re-run or record missed after restart', async t => {
  const w = await setupWorld(t);
  await w.boot();

  await w.createSaved({
    slug: 'once-stop',
    schedule: { kind: 'once', at: '2027-01-01 10:05', zone: 'UTC' },
    script: 'setInterval(() => {}, 10_000);',
  });
  await w.act({ action: 'enable', id: 'once-stop' });
  w.setNow(Date.UTC(2027, 0, 1, 10, 5, 5));
  await w.service.tick();
  await waitFor(() => w.service.detail('once-stop').automation?.running === true);

  await w.service.stop();
  w.setNow(Date.UTC(2027, 0, 1, 10, 15, 5));
  await w.restart();
  await w.service.tick();

  const detail = w.service.detail('once-stop');
  assert.equal(detail.automation?.enabled, false);
  assert.equal(detail.automation?.nextAt, undefined);
  assert.equal(detail.runs.length, 1);
  assert.equal(detail.runs[0]?.status, 'stopped');
  assert.equal(detail.runs.some(r => r.status === 'missed'), false);
});

test('failed archiveChat during saveExisting does not send or mark pending trial events as seen', async t => {
  const root = mkdtempSync(join(tmpdir(), 'automation-save-order-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const binDir = join(root, 'bin');
  const socketPath = join(root, 'daemon.sock');
  mkdirSync(state, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  makeFakePf(binDir);

  const events = createEventStore(state);
  const store = new SessionStore(state);
  let failArchive = false;
  const svc = createAutomations<typeof owner>({
    state,
    events,
    draftChats: spec => createDraftChats<typeof owner>({
      store,
      start: async agent => ({
        harness: 'pi',
        start: { public: false, agent: { id: agent.id, name: agent.name, prompt: agent.prompt } },
      }),
      archive: async () => {
        if (failArchive) throw new Error('archive failed');
      },
      restore: async () => undefined,
      erase: async () => undefined,
      ...spec,
    }),
    timing: { tickMs: 60_000 },
  });
  t.after(() => svc.stop());

  const sockServer = createServer(conn => {
    const chunks: Buffer[] = [];
    conn.on('data', chunk => chunks.push(chunk));
    conn.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const meta = body.runId ? svc.resolveRun(body.runId) : undefined;
      events.send({
        topic: body.topic,
        id: body.id,
        title: body.title,
        mode: meta?.trial ? 'trial' : 'live',
        source: 'automation',
        ...(meta?.automationId && { automationId: meta.automationId }),
        ...(body.runId && { runId: body.runId }),
      });
      conn.end('200\n');
    });
  });
  await new Promise<void>(resolve => sockServer.listen(socketPath, resolve));
  t.after(() => new Promise<void>(resolve => sockServer.close(() => resolve())));
  await svc.start({ socket: socketPath, configDir: root, pfDir: binDir });

  const opened = await svc.change(owner, { action: 'draft' });
  const d = opened.saved!;
  await svc.change(owner, {
    action: 'draft-change',
    id: d,
    slug: 'order-check',
    name: 'order-check',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    topics: ['ops.test'],
    script: 'console.log("v1");',
  });
  await svc.change(owner, { action: 'draft-save', id: d });
  await svc.change(owner, { action: 'enable', id: 'order-check' });

  await svc.change(owner, { action: 'draft', id: 'order-check' });
  await svc.ensure(owner, 'order-check');
  await svc.change(owner, {
    action: 'draft-change',
    id: 'order-check',
    script: "import { execFileSync } from 'node:child_process'; execFileSync('pf', ['event', 'send', '--topic', 'ops.test', '--id', 'ord-1', '--title', 'Order']);",
  });
  await svc.change(owner, { action: 'trial', id: 'order-check' });
  await waitFor(() => svc.detail('order-check').draft?.trial?.status === 'ok');

  failArchive = true;
  await assert.rejects(svc.change(owner, { action: 'draft-save', id: 'order-check', existing: 'send' }), /archive failed/);
  assert.equal(events.list().length, 0);
  assert.equal(events.isSeen('ops.test', 'ord-1'), false);
});

test('the automation editing session prompt delegates to automation-authoring and keeps only host draft facts', async t => {
  for (const expected of [
    /main\.ts/,
    /automation\.json/,
    /按 automation-authoring 技能做/,
    /每次动手前先重新读/,
    /不要自己运行脚本，请用户在页面上点「试跑」/,
    /保存只由用户在页面上点「保存」/,
  ]) {
    assert.match(AUTOMATION_DRAFT_RULES, expected);
  }
  const w = await setupWorld(t);
  const opened = (await w.act({ action: 'draft' })).saved!;
  const chat = await w.service.ensure(owner, opened);
  const session = w.store.sessions.get(chat.sessionId);
  assert.equal(session?.agent?.id, automationAuthoringId);
  assert.equal(session?.agent?.prompt, AUTOMATION_DRAFT_RULES);
});

function readSkillExamples(): { meta: Record<string, unknown>; script: string }[] {
  const skillPath = fileURLToPath(new URL('../../../skills/automation-authoring/SKILL.md', import.meta.url));
  const skill = readFileSync(skillPath, 'utf8');
  const jsonBlocks = [...skill.matchAll(/```json\n([\s\S]*?)```/g)].map(match => JSON.parse(match[1]!));
  const tsBlocks = [...skill.matchAll(/```ts\n([\s\S]*?)```/g)].map(match => match[1]!);
  assert.equal(jsonBlocks.length, 2);
  assert.equal(tsBlocks.length, 2);
  return jsonBlocks.map((meta, i) => ({ meta: meta as Record<string, unknown>, script: tsBlocks[i]! }));
}

test('the disk-log example from automation-authoring writes data/disk-log.json and caps history at 30', async t => {
  const { meta, script } = readSkillExamples()[0]!;
  const w = await setupWorld(t, { initialNow: Date.UTC(2027, 0, 1, 0, 59, 0) });
  await w.boot();

  const draftId = (await w.act({ action: 'draft' })).saved!;
  await w.act({ action: 'draft-change', id: draftId, ...meta, script } as AutomationChange);
  const saved = (await w.act({ action: 'draft-save', id: draftId })).saved!;
  assert.equal(saved, meta.slug);

  await w.act({ action: 'trial', id: saved });
  await waitFor(() => w.service.detail(saved).automation?.trial?.status !== 'running');
  const trial = w.service.detail(saved).automation!.trial!;
  assert.equal(trial.status, 'ok', trial.reason ?? trial.outputTail);
  assert.equal(trial.events.length, 0);

  const logFile = join(w.state, 'automations', saved, 'data', 'disk-log.json');
  const seed = Array.from({ length: 30 }, (_, i) => ({
    at: `2026-12-${String(i + 1).padStart(2, '0')}T01:00:00.000Z`,
    freeGiB: 100 + i,
    totalGiB: 500,
  }));
  writeFileSync(logFile, `${JSON.stringify(seed, null, 2)}\n`);

  await w.act({ action: 'enable', id: saved });
  w.setNow(Date.UTC(2027, 0, 1, 1, 0, 1));
  await w.service.tick();
  await waitFor(() => w.service.detail(saved).runs[0]?.status === 'ok');

  const history = JSON.parse(readFileSync(logFile, 'utf8')) as { at: string; freeGiB: number; totalGiB: number }[];
  assert.equal(history.length, 30);
  assert.equal(history[0]!.at, '2026-12-02T01:00:00.000Z');
  assert.ok(typeof history[29]!.freeGiB === 'number' && history[29]!.totalGiB > 0);
  assert.equal(w.events.list().length, 0);
});

test('the PR-review example verifies full gh flags, emits link data, and handles empty or failed gh', async t => {
  const { meta, script } = readSkillExamples()[1]!;
  const w = await setupWorld(t, { initialNow: Date.UTC(2027, 0, 1, 10, 0, 0) });
  const modeFile = join(w.root, 'gh-mode.txt');
  const expectedArgs = [
    'search', 'prs', '--review-requested=@me', '--state=open',
    '--limit', '1000', '--json', 'number,title,url,repository,author',
  ];
  writeFileSync(join(w.binDir, 'gh'), `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const expected = ${JSON.stringify(expectedArgs)};
if (JSON.stringify(args) !== JSON.stringify(expected)) {
  console.error('unexpected gh args:', JSON.stringify(args));
  process.exit(2);
}
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (mode === 'fail') {
  console.error('gh auth failed');
  process.exit(1);
}
if (mode === 'empty') {
  console.log('[]');
  process.exit(0);
}
console.log(JSON.stringify([{
  number: 42,
  title: 'Fix login redirect',
  url: 'https://github.com/acme/web/pull/42',
  repository: { nameWithOwner: 'acme/web' },
  author: { login: 'alice' },
}]));
`, { mode: 0o755 });
  await w.boot();

  const draftId = (await w.act({ action: 'draft' })).saved!;
  await w.act({ action: 'draft-change', id: draftId, ...meta, script } as AutomationChange);
  const saved = (await w.act({ action: 'draft-save', id: draftId })).saved!;
  assert.equal(saved, meta.slug);

  const stateFile = join(w.state, 'automations', saved, 'data', 'last-run.json');
  writeFileSync(modeFile, 'one');
  await w.act({ action: 'trial', id: saved });
  await waitFor(() => w.service.detail(saved).automation?.trial?.status !== 'running');
  const trial = w.service.detail(saved).automation!.trial!;
  assert.equal(trial.status, 'ok', trial.reason ?? trial.outputTail);
  assert.equal(trial.events.length, 1);
  assert.equal(trial.events[0]!.topic, 'github.review');
  assert.equal(trial.events[0]!.id, 'https://github.com/acme/web/pull/42');
  assert.equal(trial.events[0]!.title, 'acme/web#42 Fix login redirect');
  assert.deepEqual(trial.events[0]!.data, {
    url: 'https://github.com/acme/web/pull/42',
    repo: 'acme/web',
    number: 42,
    author: 'alice',
  });

  await w.act({ action: 'enable', id: saved, existing: 'skip' });
  writeFileSync(modeFile, 'fail');
  w.setNow(Date.UTC(2027, 0, 1, 10, 5, 1));
  await w.service.tick();
  await waitFor(() => w.service.detail(saved).runs.length === 1 && w.service.detail(saved).runs[0]!.status !== 'running');
  assert.equal(w.service.detail(saved).runs[0]!.status, 'failed');
  assert.equal(w.events.list().length, 0);
  assert.equal(existsSync(stateFile), false);

  writeFileSync(modeFile, 'empty');
  w.setNow(Date.UTC(2027, 0, 1, 10, 10, 1));
  await w.service.tick();
  await waitFor(() => w.service.detail(saved).runs.length === 2 && w.service.detail(saved).runs[0]!.status !== 'running');
  assert.equal(w.service.detail(saved).runs[0]!.status, 'ok');
  assert.equal(w.events.list().length, 0);
  const progress = JSON.parse(readFileSync(stateFile, 'utf8')) as { at: string; count: number };
  assert.equal(progress.count, 0);
  assert.ok(progress.at);
});
