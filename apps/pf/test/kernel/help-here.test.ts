import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fakeStation, runPf, writeDevelopLane } from '../helpers.ts';
import { deadSocketPath } from '../isolation.ts';

const profiles = (workspace: string) => JSON.stringify({ index: [
  { profile: 'default', workspace, projects: ['polyforge', 'demo'] },
  { profile: 'blue', workspace: '/elsewhere', projects: ['other'] },
] });

const templates = JSON.stringify({
  agents: [
    { id: 'coder', name: '写代码', note: '按要求改代码', callable: true },
    { id: 'docs', name: '写文档', note: '写说明', callable: false },
  ],
  harnesses: ['pi', 'claude', 'antigravity', 'codex'],
});

function world(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'pf-help-here-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'ws');
  const factory = join(root, 'workflows');
  const custom = join(root, 'custom');
  mkdirSync(ws);
  mkdirSync(custom);
  writeDevelopLane(factory);
  const status = JSON.stringify({
    harnesses: { pi: { found: true }, claude: { found: false }, codex: { found: true } },
    workflows_dir: factory,
    custom_workflows_dir: custom,
  });
  return { root, ws, factory, custom, status };
}

test('pf help here lists bound projects, agents with callable, installed harnesses and workflows, and --json matches the text', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  const st = await fakeStation(({ path }) => {
    if (path === '/profiles') return { body: profiles(w.ws) };
    if (path === '/agent/templates') return { body: templates };
    if (path === '/status?harnesses=1') return { body: w.status };
    return { status: 404, body: '404 page not found\n' };
  });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };
  const text = await runPf(['help', 'here'], env, { cwd: w.ws });
  assert.equal(text.code, 0, text.stderr);
  assert.equal(text.stderr, '');
  assert.match(text.stdout, /^What this host has now:/);
  assert.match(text.stdout, /Projects bound in this workspace:\n {2}AIHub default: polyforge, demo\n/);
  assert.doesNotMatch(text.stdout, /AIHub blue|other/);
  assert.match(text.stdout, /host's settings/);
  assert.match(text.stdout, /rule 7/);
  const coder = text.stdout.split('\n').find((line) => line.includes('coder'))!;
  assert.match(coder, /写代码/);
  assert.match(coder, /\[callable\]/);
  assert.match(coder, /按要求改代码/);
  const docs = text.stdout.split('\n').find((line) => line.includes('docs'))!;
  assert.match(docs, /写文档/);
  assert.doesNotMatch(docs, /\[callable\]/);
  assert.match(text.stdout, /Harnesses installed:\n {2}pi, codex\n/);
  assert.match(text.stdout, /Workflows:\n {2}develop {2}test lane develop\n/);

  const json = await runPf(['help', 'here', '--json'], env, { cwd: w.ws });
  assert.equal(json.code, 0, json.stderr);
  assert.equal(json.stderr, '');
  assert.deepEqual(JSON.parse(json.stdout), {
    projects: { items: [{ profile: 'default', projects: ['polyforge', 'demo'] }] },
    agents: { items: [
      { id: 'coder', name: '写代码', note: '按要求改代码', callable: true },
      { id: 'docs', name: '写文档', note: '写说明', callable: false },
    ] },
    harnesses: { items: ['pi', 'codex'] },
    workflows: { items: [{ name: 'develop', summary: 'test lane develop' }] },
  });
});

test('pf help here gives the readable sections when one section cannot be read', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  const st = await fakeStation(({ path }) => {
    if (path === '/profiles') return { body: profiles(w.ws) };
    if (path === '/agent/templates') return { status: 500, body: '{"code":"CORE-500","detail":"agents broke"}' };
    if (path === '/status?harnesses=1') return { body: w.status };
    return { status: 404, body: '404 page not found\n' };
  });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };
  const text = await runPf(['help', 'here'], env, { cwd: w.ws });
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /AIHub default: polyforge, demo/);
  assert.match(text.stdout, /CORE-500: agents broke/);
  assert.match(text.stdout, /Harnesses installed:\n {2}pi, codex/);
  assert.match(text.stdout, /Workflows:\n {2}develop/);
  const doc = JSON.parse((await runPf(['help', 'here', '--json'], env, { cwd: w.ws })).stdout);
  assert.deepEqual(doc.agents, { error: 'CORE-500: agents broke' });
  assert.deepEqual(doc.projects, { items: [{ profile: 'default', projects: ['polyforge', 'demo'] }] });

  const statusDown = await fakeStation(({ path }) => {
    if (path === '/profiles') return { body: profiles(w.ws) };
    if (path === '/agent/templates') return { body: templates };
    if (path === '/status?harnesses=1') return { status: 503, body: '{"code":"DAEMON-503","detail":"status broke"}' };
    return { status: 404, body: '404 page not found\n' };
  });
  t.after(() => statusDown.close());
  const other = await runPf(['help', 'here'], { PF_DAEMON_SOCKET: statusDown.socket }, { cwd: w.ws });
  assert.equal(other.code, 0, other.stderr);
  assert.match(other.stdout, /AIHub default: polyforge, demo/);
  assert.match(other.stdout, /写代码/);
  assert.match(other.stdout, /DAEMON-503: status broke/);
  assert.equal(other.stdout.split('DAEMON-503: status broke').length - 1, 2);
});

test('pf help here says a workflow step has no permission where the station refuses it, and gives the rest', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  const st = await fakeStation(({ path, headers }) => {
    const token = (headers.authorization ?? '').startsWith('Bearer pfst_');
    if (token && (path === '/profiles' || path === '/agent/templates')) {
      return { status: 403, body: '{"code":"DAEMON-403","detail":"this route serves a human session only"}' };
    }
    if (path === '/profiles') return { body: profiles(w.ws) };
    if (path === '/agent/templates') return { body: templates };
    if (path === '/status?harnesses=1') return { body: w.status };
    return { status: 404, body: '404 page not found\n' };
  });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: `pfst_${'a'.repeat(43)}` };
  const text = await runPf(['help', 'here'], env, { cwd: w.ws });
  assert.equal(text.code, 0, text.stderr);
  assert.equal(text.stderr, '');
  const denied = 'a workflow step has no permission to read this';
  assert.equal(text.stdout.split(denied).length - 1, 2);
  assert.match(text.stdout, /Harnesses installed:\n {2}pi, codex\n/);
  assert.match(text.stdout, /Workflows:\n {2}develop {2}test lane develop\n/);
  const json = await runPf(['help', 'here', '--json'], env, { cwd: w.ws });
  assert.equal(json.code, 0, json.stderr);
  const doc = JSON.parse(json.stdout);
  assert.deepEqual(doc.projects, { error: denied });
  assert.deepEqual(doc.agents, { error: denied });
  assert.deepEqual(doc.harnesses, { items: ['pi', 'codex'] });
  assert.deepEqual(doc.workflows, { items: [{ name: 'develop', summary: 'test lane develop' }] });
});

test('pf help here exits 1 and says the station is not running when it cannot be reached', { timeout: 30_000 }, async () => {
  const dead = deadSocketPath();
  const text = await runPf(['help', 'here'], { PF_DAEMON_SOCKET: dead });
  assert.equal(text.code, 1);
  assert.equal(text.stdout, '');
  assert.match(text.stderr, /station is not running/);
  assert.doesNotMatch(text.stderr, /http:|\.sock/);
  const json = await runPf(['help', 'here', '--json'], { PF_DAEMON_SOCKET: dead });
  assert.equal(json.code, 1);
  assert.equal(json.stdout, '');
  const envelope = JSON.parse(json.stderr);
  assert.equal(envelope.code, 'DAEMON-410');
  assert.match(envelope.detail, /station is not running/);
  assert.doesNotMatch(envelope.detail, /http:|\.sock/);
});
