// feedback.test.ts — `pf feedback` in-process against a fake station. The default preview carries no chat and no
// code; issue prints a prefilled GitHub issue link without a removed item, cuts a long body and prints the rest below
// it, refuses a secret-shaped item, and writes nothing; inside a step or a task agent the verb is refused; send and
// list are gone.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { feedback as fb } from '../../../../packages/host/src/index.ts';
import { noIndex, runPf, scratch, startStation } from '../verbs-file/helpers.ts';

const T = { timeout: 30_000 };

async function setup() {
  const sc = await scratch();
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
  const { sc, env } = await setup();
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
  const { sc, env } = await setup();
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

test('issue: a prefilled GitHub link without the removed item, the public notice, nothing written', T, async () => {
  const { sc, data, env } = await setup();
  try {
    const draftFile = join(sc.dir, 'draft.json');
    const d: fb.Draft = {
      kind: 'bug', summary: 'the build step failed', expected: 'it passes', error_code: 'DAEMON-410', versions: { pf: 'v0.3.0-rc.3' },
      items: [fb.item('system', 'System', 'os: linux'), { ...fb.item('log', 'Log tail', 'private path /home/u'), keep: false }],
    };
    writeFileSync(draftFile, JSON.stringify(d));
    const r1 = await runPf(['--json', 'feedback', 'issue', '--from', draftFile], env);
    assert.equal(r1.code, 0, r1.stderr);
    const a1 = JSON.parse(r1.stdout) as { title: string; url: string; rest: string };
    assert.equal(a1.title, 'the build step failed');
    assert.ok(a1.url.startsWith('https://github.com/silgrid/polyforge/issues/new?title='), a1.url);
    const body = new URL(a1.url).searchParams.get('body')!;
    assert.match(body, /os: linux/);
    assert.doesNotMatch(body, /private path/);
    assert.equal(a1.rest, '');
    const r2 = await runPf(['feedback', 'issue', '--from', '-'], env, { stdin: JSON.stringify(d) });
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.stdout, `${a1.url}\n\nThis will be published on GitHub, publicly: open the link in a browser, check it and submit.\n`);
    assert.deepEqual(readdirSync(data), []);
  } finally {
    sc.cleanup();
  }
});

test('issue: a body too long for the link is cut, the rest printed below it whole', T, async () => {
  const { sc, env } = await setup();
  try {
    const log = Array.from({ length: 200 }, (_, i) => `line ${i} ${'y'.repeat(60)}`).join('\n');
    const d: fb.Draft = { summary: 'long', items: [fb.item('log', 'Log tail', log)] };
    const r = await runPf(['feedback', 'issue', '--from', '-'], env, { stdin: JSON.stringify(d) });
    assert.equal(r.code, 0, r.stderr);
    const [url, ...after] = r.stdout.split('\n');
    const head = new URL(url!).searchParams.get('body')!;
    assert.ok(head.endsWith(fb.REST_MARKER));
    const sep = 'Copy everything below this line and paste it at the end of the issue:\n\n';
    const tail = after.join('\n');
    assert.ok(tail.includes(sep), r.stdout.slice(0, 400));
    const rest = tail.slice(tail.indexOf(sep) + sep.length);
    assert.equal(head.slice(0, -fb.REST_MARKER.length) + rest, fb.issueOf(d).body);
  } finally {
    sc.cleanup();
  }
});

test('issue with a secret-shaped item is refused CORE-422 naming the item; send and list are unknown', T, async () => {
  const { sc, data, env } = await setup();
  try {
    const d: fb.Draft = { summary: 'it broke', items: [fb.item('log', 'Log tail', 'export GITHUB_TOKEN=ghp_' + 'b'.repeat(36))] };
    const r = await runPf(['--json', 'feedback', 'issue', '--from', '-'], env, { stdin: JSON.stringify(d) });
    assert.equal(r.code, 1);
    const env1 = JSON.parse(r.stdout || r.stderr) as { code: string; detail: string };
    assert.equal(env1.code, 'CORE-422');
    assert.match(env1.detail, /items\.log holds something shaped like a secret \(github_token\)/);
    assert.deepEqual(readdirSync(data), []);
    for (const gone of ['send', 'list']) {
      const g = await runPf(['feedback', gone], env);
      assert.equal(g.code, 1);
      assert.match(g.stderr, /expected preview or issue/);
    }
  } finally {
    sc.cleanup();
  }
});

test('feedback is refused inside a workflow step and a task agent', T, async () => {
  const { sc, env } = await setup();
  try {
    const step = await runPf(['feedback', 'issue', '--from', '-'], { ...env, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'tok' });
    assert.equal(step.code, 1);
    assert.match(step.stderr, /pf feedback refused inside a workflow step/);
    const task = await runPf(['feedback', 'issue', '--from', '-'], { ...env, PF_TASK_ID: 'tsk_1', PF_DAEMON_ID: 'm-test', PF_TASK_TOKEN: 'tok' });
    assert.equal(task.code, 1);
    assert.match(task.stderr, /refused inside a task agent/);
  } finally {
    sc.cleanup();
  }
});
