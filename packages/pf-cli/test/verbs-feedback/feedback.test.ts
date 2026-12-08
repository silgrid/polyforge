// feedback.test.ts — `pf feedback` in-process against a fake station and a fake feedback intake on 127.0.0.1 that
// checks the install signature as the Go intake does (run inside a network namespace). The default preview carries no
// chat and no code; a removed item is not sent; a secret-shaped item is refused before anything is stored; with the
// intake down or closed the report waits in the outbox and a later send or the resend delivers it under the same id;
// the same signature twice is one work item; list shows the state the intake reports; inside a step or a task agent
// the verb is refused.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as fb from '@polyforge/pf-core/feedback';
import { canonical } from '@polyforge/pf-core/machinesign';
import { noIndex, runPf, scratch, startStation } from '../verbs-file/helpers.ts';

const T = { timeout: 30_000 };
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

interface Report {
  id: string;
  summary: string;
  error_code?: string;
  versions?: Record<string, string>;
  context?: { id: string; label: string; content: string }[];
}

/** The fake intake: signature check, one work item per (error code, pf version), resends answered with the first acceptance. */
async function startIntake() {
  const reports: (Report & { installID: string; slug: string })[] = [];
  const state = new Map<string, string>();
  let mode: 'up' | 'closed' = 'up';
  let seq = 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const answer = (status: number, v: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(typeof v === 'string' ? v : JSON.stringify(v));
      };
      if (mode === 'closed' || req.url !== '/api/v1/feedback') return answer(404, '404 page not found\n');
      const pub = Buffer.from(String(req.headers['x-pf-install-key'] ?? ''), 'base64');
      const id = fb.installID(pub);
      const msg = canonical(req.method!, req.url, body, BigInt(String(req.headers['x-pf-timestamp'])), id, String(req.headers['x-pf-nonce']));
      const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, pub]), format: 'der', type: 'spki' });
      if (!verify(null, msg, key, Buffer.from(String(req.headers['x-pf-signature']), 'hex'))) return answer(401, { code: 'AUTH-401', detail: 'bad signature' });
      if (req.method === 'GET') {
        return answer(200, { reports: reports.filter((r) => r.installID === id).map((r) => ({ feedback_id: `fb_${r.id}`, client_id: r.id, created_at: '2026-12-08T10:00:00Z', state: state.get(r.slug) ?? 'received', ...(state.get(r.slug) === 'fixed' ? { fixed_in: 'v0.3.1' } : {}) })) });
      }
      const r = JSON.parse(body.toString('utf8')) as Report;
      const again = reports.find((x) => x.installID === id && x.id === r.id);
      if (again) return answer(201, { feedback_id: `fb_${r.id}`, work_item_slug: again.slug, merged: false });
      const same = r.error_code ? reports.find((x) => x.error_code === r.error_code && x.versions?.pf === r.versions?.pf) : undefined;
      const slug = same ? same.slug : `polyforge#${++seq}`;
      reports.push({ ...r, installID: id, slug });
      answer(201, { feedback_id: `fb_${r.id}`, work_item_slug: slug, merged: same !== undefined });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    reports,
    setMode: (m: 'up' | 'closed') => (mode = m),
    setState: (slug: string, s: string) => state.set(slug, s),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function setup() {
  const sc = scratch();
  const data = join(sc.dir, 'data');
  mkdirSync(data, { recursive: true });
  return { sc, data, env: { ...sc.env, POLYFORGE_DATA_DIR: data } };
}

const snapshot = JSON.stringify({
  work_item: 'wi_1', slug: 'polyforge#7', known: true, hub_status: 'running',
  job: { status: 'running' },
  execution: { workflow_status: 'running', current_step: 'build', steps: { build: { status: 'failed' } } },
  events: [{ at: '2026-12-08T10:00:00Z', kind: 'step_failed', body: { error: 'DAEMON-410 station gone' }, seq: 1 }],
  last_seq: 1,
});

test('preview: versions, system, the work item and its events; no chat and no code unless asked for', T, async () => {
  const { sc, env } = setup();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /status': { status: 200, body: JSON.stringify({ version: 'v0.3.0-rc.3' }) },
    'GET /jobs/polyforge%237/watch?after=0': { status: 200, body: snapshot },
  });
  try {
    const log = join(sc.dir, 'step.log');
    writeFileSync(log, Array.from({ length: 300 }, (_, i) => `log line ${i}`).join('\n'));
    const r = await runPf(['--json', 'feedback', 'preview', '--wi', 'polyforge#7', '--log', log, '--error-code', 'DAEMON-410', '--client-version', '0.3.0'], { ...env, PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 0, r.stderr);
    const d = JSON.parse(r.stdout) as fb.Draft;
    assert.equal(d.summary, '');
    assert.equal(d.error_code, 'DAEMON-410');
    assert.deepEqual(Object.keys(d.versions!).sort(), ['client', 'pf', 'station']);
    assert.equal(d.versions!.station, 'v0.3.0-rc.3');
    assert.deepEqual(d.items!.map((i) => i.id), ['system', 'work-item', 'events', 'log']);
    assert.ok(d.items!.every((i) => i.keep === true));
    assert.match(d.items![1]!.content, /step build: failed/);
    assert.match(d.items![2]!.content, /step_failed .*DAEMON-410/);
    assert.equal(d.items![3]!.content.split('\n').length, 200);
    assert.ok(!d.items!.some((i) => i.id === 'chat' || i.id === 'code'));
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('preview without a station still answers (the work item says why); --include chat needs --wi', T, async () => {
  const { sc, env } = setup();
  try {
    const r = await runPf(['--json', 'feedback', 'preview', '--wi', 'polyforge#7'], { ...env, PF_DAEMON_SOCKET: join(sc.dir, 'none.sock') });
    assert.equal(r.code, 0, r.stderr);
    const d = JSON.parse(r.stdout) as fb.Draft;
    assert.match(d.items!.find((i) => i.id === 'work-item')!.content, /^could not be read: DAEMON-410/);
    const bad = await runPf(['feedback', 'preview', '--include', 'chat'], { ...env, PF_DAEMON_SOCKET: join(sc.dir, 'none.sock') });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /--include chat needs --wi/);
    const odd = await runPf(['feedback', 'preview', '--include', 'mail'], { ...env, PF_DAEMON_SOCKET: join(sc.dir, 'none.sock') });
    assert.match(odd.stderr, /chat or code/);
  } finally {
    sc.cleanup();
  }
});

test('send: a removed item is not sent; the same signature twice is one work item; list follows the intake\'s state', T, async () => {
  const { sc, data, env } = setup();
  const intake = await startIntake();
  try {
    const draftFile = join(sc.dir, 'draft.json');
    const d: fb.Draft = {
      kind: 'bug', summary: 'the build step failed', expected: 'it passes', error_code: 'DAEMON-410', versions: { pf: 'v0.3.0-rc.3' },
      items: [fb.item('system', 'System', 'os: linux'), { ...fb.item('log', 'Log tail', 'private path /home/u'), keep: false }],
    };
    writeFileSync(draftFile, JSON.stringify(d));
    const e = { ...env, PF_FEEDBACK_ENDPOINT: intake.endpoint };
    const r1 = await runPf(['--json', 'feedback', 'send', '--from', draftFile], e);
    assert.equal(r1.code, 0, r1.stderr);
    const a1 = JSON.parse(r1.stdout) as { state: string; work_item_slug: string; merged: boolean };
    assert.deepEqual([a1.state, a1.work_item_slug, a1.merged], ['sent', 'polyforge#1', false]);
    assert.deepEqual(intake.reports[0]!.context!.map((c) => c.id), ['system']);
    const r2 = await runPf(['feedback', 'send', '--from', '-'], e, { stdin: JSON.stringify(d) });
    assert.equal(r2.code, 0, r2.stderr);
    assert.match(r2.stdout, /^feedback [0-9a-f-]+ sent: added to the earlier report polyforge#1\n$/);
    assert.equal(new Set(intake.reports.map((x) => x.slug)).size, 1);
    assert.equal(readdirSync(join(data, 'feedback', 'sent')).length, 2);
    intake.setState('polyforge#1', 'fixed');
    const l = await runPf(['--json', 'feedback', 'list'], e);
    assert.equal(l.code, 0, l.stderr);
    const rows = (JSON.parse(l.stdout) as { reports: { state: string; fixed_in?: string }[] }).reports;
    assert.deepEqual(rows.map((x) => [x.state, x.fixed_in]), [['fixed', 'v0.3.1'], ['fixed', 'v0.3.1']]);
    const human = await runPf(['feedback', 'list'], e);
    assert.match(human.stdout, /^ID +CREATED +STATE +SUMMARY +NOTE\n/);
    assert.match(human.stdout, /fixed +the build step failed +polyforge#1 fixed in v0\.3\.1/);
  } finally {
    await intake.close();
    sc.cleanup();
  }
});

test('send with a secret-shaped item is refused CORE-422 naming the item, and nothing is stored or sent', T, async () => {
  const { sc, data, env } = setup();
  const intake = await startIntake();
  try {
    const d: fb.Draft = { summary: 'it broke', items: [fb.item('log', 'Log tail', 'export GITHUB_TOKEN=ghp_' + 'b'.repeat(36))] };
    const r = await runPf(['--json', 'feedback', 'send', '--from', '-'], { ...env, PF_FEEDBACK_ENDPOINT: intake.endpoint }, { stdin: JSON.stringify(d) });
    assert.equal(r.code, 1);
    const env1 = JSON.parse(r.stdout || r.stderr) as { code: string; detail: string };
    assert.equal(env1.code, 'CORE-422');
    assert.match(env1.detail, /context\.log holds something shaped like a secret \(github_token\)/);
    assert.equal(intake.reports.length, 0);
    assert.deepEqual(readdirSync(data), []);
  } finally {
    await intake.close();
    sc.cleanup();
  }
});

test('offline: the intake closed keeps the report queued; once it opens the resend delivers it under the same id', T, async () => {
  const { sc, data, env } = setup();
  const intake = await startIntake();
  try {
    intake.setMode('closed');
    const e = { ...env, PF_FEEDBACK_ENDPOINT: intake.endpoint };
    const r = await runPf(['feedback', 'send', '--from', '-'], e, { stdin: JSON.stringify({ summary: 'no answer' }) });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /kept in the outbox \(HTTP 404: 404 page not found\); the station resends it/);
    const queued = await runPf(['--json', 'feedback', 'list'], e);
    const q = (JSON.parse(queued.stdout) as { reports: { id: string; state: string }[] }).reports;
    assert.deepEqual(q.map((x) => x.state), ['queued']);
    intake.setMode('up');
    // the station's resend, forced past the wait
    const res = await fb.flush(join(data, 'feedback'), { fetch: (u, i) => fetch(u, i), now: () => new Date(), force: true });
    assert.equal(res[0]!.outcome.kind, 'sent');
    assert.equal(intake.reports.length, 1);
    assert.equal(intake.reports[0]!.id, q[0]!.id);
    assert.equal(JSON.parse(readFileSync(join(data, 'feedback', 'sent', `${q[0]!.id}.json`), 'utf8')).attempts, 2);
  } finally {
    await intake.close();
    sc.cleanup();
  }
});

test('send with no endpoint configured keeps the report and says so', T, async () => {
  const { sc, env } = setup();
  try {
    const r = await runPf(['feedback', 'send', '--from', '-'], env, { stdin: JSON.stringify({ summary: 'later' }) });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /kept in the outbox \(no feedback endpoint is configured\)/);
  } finally {
    sc.cleanup();
  }
});

test('feedback is refused inside a workflow step and a task agent, nothing sent', T, async () => {
  const { sc, env } = setup();
  try {
    const step = await runPf(['feedback', 'list'], { ...env, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'tok' });
    assert.equal(step.code, 1);
    assert.match(step.stderr, /pf feedback refused inside a workflow step/);
    const task = await runPf(['feedback', 'list'], { ...env, PF_TASK_ID: 'tsk_1', PF_DAEMON_ID: 'm-test', PF_TASK_TOKEN: 'tok' });
    assert.equal(task.code, 1);
    assert.match(task.stderr, /refused inside a task agent/);
  } finally {
    sc.cleanup();
  }
});
