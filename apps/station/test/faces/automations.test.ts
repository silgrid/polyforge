// carries: apps/station/src/faces/automations.ts apps/station/src/faces/sessions.ts apps/station/src/services.ts apps/station/src/station.ts packages/automation/src/service.ts packages/contract/src/ops/http.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  automationAuthoringId,
  type AutomationDetailReply,
  type AutomationEventsReply,
  type AutomationRunOutputReply,
  type AutomationsReply,
  type AutomationVersions,
  type SystemNotices,
} from '@polyforge/contract';
import type { Adapter } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../../src/station.ts';

const password = 'fixture-password';
const origin = 'https://station.test';

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(30);
  }
  throw new Error('Timed out waiting for condition');
}

async function setupStation(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'station-automations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const state = join(root, 'state');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(state, { recursive: true });

  const adapter: Adapter = {
    available: async () => true,
    start: async () => { throw new Error('unexpected runtime start'); },
  };
  const config = readConfig({
    PF_STATION_PASSWORD: password,
    PF_STATION_ORIGIN: origin,
    PF_STATION_WORKSPACE: workspace,
    PF_STATION_STATE: state,
    PF_STATION_PF: join(root, 'pf'),
  });
  const station = createStation({
    config,
    adapters: { pi: adapter, claude: adapter },
    resourceRoots: { cgroup: root, proc: root },
  });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  t.after(() => station.close());

  const { port } = station.server.address() as AddressInfo;

  function rawReq(path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
    return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: any }>((resolve, reject) => {
      const payload = init.body !== undefined ? JSON.stringify(init.body) : undefined;
      const req = request({
        host: '127.0.0.1',
        port,
        path,
        method: init.method ?? 'GET',
        headers: {
          host: 'station.test',
          origin,
          ...(payload !== undefined && { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }),
          ...init.headers,
        },
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text ? JSON.parse(text) : undefined });
        });
      });
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  const login = await rawReq('/api/web-auth', { method: 'POST', body: { password } });
  assert.equal(login.status, 200);
  const setCookie = login.headers['set-cookie'];
  const cookie = (Array.isArray(setCookie) ? setCookie[0]! : setCookie!).split(';', 1)[0]!;

  async function api(path: string, init: { method?: string; body?: unknown } = {}) {
    const res = await rawReq(path, { method: init.method, body: init.body, headers: { cookie } });
    return { status: res.status, body: res.body };
  }

  return { root, state, station, api };
}

test('automation HTTP routes cover list, detail, draft, editing session, save, versions, enable, disable, trial, run output, events, and failure notices', { timeout: 25_000 }, async t => {
  const { root, station, api } = await setupStation(t);

  const initial = await api('/api/automations');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body, { automations: [], drafts: [] });

  const opened = await api('/api/automations', { method: 'POST', body: { action: 'draft' } });
  assert.equal(opened.status, 200);
  const draftId = (opened.body as AutomationsReply).saved!;
  assert.ok(draftId);

  const chatRes = await api('/api/agent/new', {
    method: 'POST',
    body: { type: 'ensure_session', automation: draftId },
  });
  assert.equal(chatRes.status, 200);
  assert.equal(chatRes.body.success, true);
  assert.equal(station.services.sessions.store.sessions.get(chatRes.body.sessionId)?.agent?.id, automationAuthoringId);

  const sessionsList = await api('/api/sessions');
  assert.equal(sessionsList.status, 200);
  assert.equal((sessionsList.body.sessions as { id: string }[]).some(s => s.id === chatRes.body.sessionId), false);

  const edited = await api('/api/automations', {
    method: 'POST',
    body: {
      action: 'draft-change',
      id: draftId,
      slug: 'nightly-check',
      name: '巡检任务',
      note: '检查服务状态',
      schedule: { kind: 'repeat', everyMinutes: 5 },
      topics: ['ops.check'],
      script: 'console.log("station-trial-ok");',
    },
  });
  assert.equal(edited.status, 200);

  const beforeStartTrial = await api('/api/automations', { method: 'POST', body: { action: 'trial', id: draftId } });
  assert.equal(beforeStartTrial.status, 409);
  assert.match(beforeStartTrial.body.error, /主机还在启动/);

  await station.services.automations.start({ socket: join(root, 'unused.sock'), configDir: root });

  const trialStarted = await api('/api/automations', { method: 'POST', body: { action: 'trial', id: draftId } });
  assert.equal(trialStarted.status, 200);
  assert.ok((trialStarted.body as AutomationsReply).runId);

  await waitFor(async () => {
    const d = await api(`/api/automations/${encodeURIComponent(draftId)}`);
    return (d.body as AutomationDetailReply).draft?.trial?.status === 'ok';
  });

  const saved = await api('/api/automations', { method: 'POST', body: { action: 'draft-save', id: draftId } });
  assert.equal(saved.status, 200);
  assert.equal((saved.body as AutomationsReply).saved, 'nightly-check');

  const versions = await api('/api/automations/nightly-check/versions');
  assert.equal(versions.status, 200);
  assert.equal((versions.body as AutomationVersions).versions.length, 1);

  const enabled = await api('/api/automations', { method: 'POST', body: { action: 'enable', id: 'nightly-check' } });
  assert.equal(enabled.status, 200);
  assert.equal((enabled.body as AutomationsReply).automations[0]?.enabled, true);

  station.services.events.send({
    topic: 'ops.check',
    id: 'evt-1',
    title: 'Check event',
    source: 'automation',
    automationId: 'nightly-check',
  });
  const evList = await api('/api/automation-events?topic=ops.check&automationId=nightly-check&limit=10');
  assert.equal(evList.status, 200);
  assert.equal((evList.body as AutomationEventsReply).events.length, 1);

  await api('/api/automations', { method: 'POST', body: { action: 'draft', id: 'nightly-check' } });
  await api('/api/automations', {
    method: 'POST',
    body: { action: 'draft-change', id: 'nightly-check', script: 'console.error("fail-3"); process.exit(1);' },
  });
  await api('/api/automations', { method: 'POST', body: { action: 'draft-save', id: 'nightly-check' } });

  for (let i = 1; i <= 3; i++) {
    const beforeTick = (await api('/api/automations/nightly-check')).body as AutomationDetailReply;
    const dueAt = beforeTick.automation!.nextAt!;
    await station.services.automations.tick(dueAt + 1_000);
    await waitFor(async () => {
      const d = await api('/api/automations/nightly-check');
      return (d.body as AutomationDetailReply).runs.filter(r => r.status === 'failed').length === i;
    });
  }

  const detailAfterFail = (await api('/api/automations/nightly-check')).body as AutomationDetailReply;
  const failedRun = detailAfterFail.runs[0]!;
  const outputRes = await api(`/api/automations/nightly-check/runs/${encodeURIComponent(failedRun.id)}`);
  assert.equal(outputRes.status, 200);
  assert.match((outputRes.body as AutomationRunOutputReply).output, /fail-3/);

  const noticesRes = await api('/api/notices');
  assert.equal(noticesRes.status, 200);
  const notices = (noticesRes.body as SystemNotices).notices;
  assert.ok(notices.some(n => n.id.startsWith('automation-failed:nightly-check:') && n.reason.includes('连续失败 3 次')));

  const disabled = await api('/api/automations', { method: 'POST', body: { action: 'disable', id: 'nightly-check' } });
  assert.equal(disabled.status, 200);
  assert.equal((disabled.body as AutomationsReply).automations[0]?.enabled, false);

  const deleted = await api('/api/automations', { method: 'POST', body: { action: 'delete', id: 'nightly-check' } });
  assert.equal(deleted.status, 200);
  assert.equal((deleted.body as AutomationsReply).automations.length, 0);
});
