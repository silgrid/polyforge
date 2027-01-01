import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HostHere } from '@polyforge/contract';
import { fakeStation, runPf } from '../helpers.ts';
import { deadSocketPath } from '../isolation.ts';

function sampleReport(): HostHere {
  return {
    projects: { items: [{ profile: 'default', projects: ['polyforge', 'demo'] }] },
    harnesses: { items: ['pi', 'codex'] },
    agents: {
      items: [
        {
          id: 'coder', name: '写代码', note: '按要求改代码', source: 'builtin',
          callable: true, onDuty: false, models: ['claude:opus:high'], access: 'allow-all',
          timers: [], topics: [],
        },
        {
          id: 'review-pr', name: '代审', note: '按来信审 PR', source: 'custom',
          callable: false, onDuty: true, models: ['pi:gateway/model-a'], access: 'look',
          timers: [{ at: '09:00', zone: 'Asia/Shanghai', days: [1, 3, 5] }],
          topics: ['github.review'],
        },
        {
          id: 'review-pr-2', name: '代审', note: '第二个代审', source: 'aihub',
          callable: false, onDuty: false, models: [], timers: [], topics: [],
        },
        {
          id: 'liaison', name: '联络员', note: '转信', source: 'builtin',
          callable: false, onDuty: true, liaison: true, models: [], access: 'look',
          timers: [], topics: [],
        },
      ],
    },
    skills: {
      items: [
        { id: 'polyforge', name: '用 Polyforge', note: '教 AI 用 pf 命令', when: '路由命令', source: 'builtin', readonly: true },
        { id: 'api-check', name: '接口变更核对', note: '', when: '改动对外接口时核对清单', source: 'custom', readonly: false },
      ],
    },
    workflows: {
      items: [
        {
          name: 'develop', summary: 'default delivery lane', source: 'builtin',
          params: { mode: 'fast' },
          steps: [{ id: 'build', kind: 'session' }, { id: 'merge', kind: 'tool', tool: 'merge' }],
          done: ['evidence:plan-light', 'handoff:verdict'],
          ticketOnly: true,
        },
        {
          name: 'notes', summary: 'write notes', source: 'custom',
          params: {},
          steps: [{ id: 'fetch', kind: 'script' }, { id: 'write', kind: 'session' }],
          done: ['file:artifacts/notes.md'],
          ticketOnly: false,
        },
      ],
    },
    automations: {
      items: [
        {
          id: 'github-review-prs', name: '待我评审的 PR', note: '轮询 PR', source: 'custom',
          enabled: true, schedule: 'every 5m', topics: ['github.review'],
          lastRun: { status: 'ok', at: Date.UTC(2027, 0, 1, 8, 0, 0) },
        },
        {
          id: 'daily-disk', name: '磁盘记录', note: '记空间', source: 'aihub',
          enabled: false, schedule: 'repeat 09:00 (Asia/Shanghai)', topics: [],
        },
      ],
    },
    topics: {
      items: [
        {
          name: 'github.review',
          emitters: [{ id: 'github-review-prs', name: '待我评审的 PR' }],
          listeners: [{ id: 'review-pr', name: '代审' }],
          lastEvent: { at: Date.UTC(2027, 0, 1, 7, 30, 0), dataType: 'object', dataKeys: ['author', 'number', 'url'] },
        },
        {
          name: 'only.listened',
          emitters: [],
          listeners: [{ id: 'review-pr', name: '代审' }],
        },
        {
          name: 'scalar.topic',
          emitters: [],
          listeners: [],
          lastEvent: { at: Date.UTC(2027, 0, 1, 7, 0, 0), dataType: 'array' },
        },
      ],
    },
  };
}

test('pf help here requests GET /host/here with cwd, renders all seven sections with sources and statuses, and --json matches', { timeout: 30_000 }, async (t) => {
  const report = sampleReport();
  const st = await fakeStation(({ path }) => {
    if (path.startsWith('/host/here')) return { body: JSON.stringify(report) };
    return { status: 404, body: '404 page not found\n' };
  });
  t.after(() => st.close());

  const env = { PF_DAEMON_SOCKET: st.socket };
  const text = await runPf(['help', 'here'], env, { cwd: '/tmp/ws-alpha' });
  assert.equal(text.code, 0, text.stderr);
  assert.equal(text.stderr, '');
  assert.equal(st.seen.length, 1);
  assert.equal(st.seen[0]!.method, 'GET');
  assert.equal(st.seen[0]!.path, '/host/here?cwd=%2Ftmp%2Fws-alpha');

  assert.match(text.stdout, /^What this host has now:/);
  assert.match(text.stdout, /AIHub default: polyforge, demo/);
  assert.match(text.stdout, /Harnesses installed:\n {2}pi, codex/);
  assert.match(text.stdout, /写代码 {2}coder.*内置.*可派.*按要求改代码/);
  assert.match(text.stdout, /代审 {2}review-pr.*自定义.*值守.*按来信审 PR/);
  assert.match(text.stdout, /用 Polyforge {2}polyforge.*内置.*教 AI 用 pf 命令/);
  assert.match(text.stdout, /接口变更核对 {2}api-check.*自定义/);
  assert.match(text.stdout, /develop.*内置.*default delivery lane/);
  assert.match(text.stdout, /notes.*自定义.*write notes/);
  assert.match(text.stdout, /待我评审的 PR {2}github-review-prs.*自定义.*启用/);
  assert.match(text.stdout, /磁盘记录 {2}daily-disk.*AIHub.*停用/);
  assert.match(text.stdout, /github\.review/);
  assert.match(text.stdout, /only\.listened/);

  const json = await runPf(['help', 'here', '--json'], env, { cwd: '/tmp/ws-alpha' });
  assert.equal(json.code, 0, json.stderr);
  assert.equal(json.stderr, '');
  assert.deepEqual(JSON.parse(json.stdout), report);
});

test('pf help here <kind> <name-or-id> renders detail for each kind and omits dispatch command for liaison', { timeout: 30_000 }, async (t) => {
  const report = sampleReport();
  const st = await fakeStation(({ path }) => {
    if (path.startsWith('/host/here')) return { body: JSON.stringify(report) };
    return { status: 404, body: '404 page not found\n' };
  });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };

  const agent = await runPf(['help', 'here', 'agent', 'review-pr'], env);
  assert.equal(agent.code, 0, agent.stderr);
  assert.match(agent.stdout, /代审 \(review-pr\)/);
  assert.match(agent.stdout, /自定义/);
  assert.match(agent.stdout, /pi:gateway\/model-a/);
  assert.match(agent.stdout, /look/);
  assert.match(agent.stdout, /09:00/);
  assert.match(agent.stdout, /github\.review/);
  assert.match(agent.stdout, /pf agent start --agent review-pr --text/);

  const liaison = await runPf(['help', 'here', 'agent', '联络员'], env);
  assert.equal(liaison.code, 0, liaison.stderr);
  assert.doesNotMatch(liaison.stdout, /pf agent start/);

  const skill = await runPf(['help', 'here', 'skill', 'polyforge'], env);
  assert.equal(skill.code, 0, skill.stderr);
  assert.match(skill.stdout, /polyforge/);
  assert.match(skill.stdout, /路由命令/);
  assert.match(skill.stdout, /内置/);
  assert.match(skill.stdout, /Read-only: yes/);

  const wfTicket = await runPf(['help', 'here', 'workflow', 'develop'], env);
  assert.equal(wfTicket.code, 0, wfTicket.stderr);
  assert.match(wfTicket.stdout, /mode=fast/);
  assert.match(wfTicket.stdout, /build \(session\)/);
  assert.match(wfTicket.stdout, /merge \(tool:merge\)/);
  assert.match(wfTicket.stdout, /evidence:plan-light/);
  assert.match(wfTicket.stdout, /--bundle develop/);
  assert.doesNotMatch(wfTicket.stdout, /pf workflow start develop/);

  const wfFree = await runPf(['help', 'here', 'workflow', 'notes'], env);
  assert.equal(wfFree.code, 0, wfFree.stderr);
  assert.match(wfFree.stdout, /fetch \(script\)/);
  assert.match(wfFree.stdout, /pf workflow start notes/);

  const auto = await runPf(['help', 'here', 'automation', 'github-review-prs'], env);
  assert.equal(auto.code, 0, auto.stderr);
  assert.match(auto.stdout, /every 5m/);
  assert.match(auto.stdout, /启用/);
  assert.match(auto.stdout, /github\.review/);
  assert.match(auto.stdout, /ok/);

  const topic = await runPf(['help', 'here', 'topic', 'github.review'], env);
  assert.equal(topic.code, 0, topic.stderr);
  assert.match(topic.stdout, /github-review-prs/);
  assert.match(topic.stdout, /review-pr/);
  assert.match(topic.stdout, /author, number, url/);
  assert.match(topic.stdout, /pf event send --topic github\.review/);

  const scalar = await runPf(['help', 'here', 'topic', 'scalar.topic'], env);
  assert.equal(scalar.code, 0, scalar.stderr);
  assert.match(scalar.stdout, /array/);

  const topicJson = await runPf(['help', 'here', 'topic', 'github.review', '--json'], env);
  assert.equal(topicJson.code, 0, topicJson.stderr);
  assert.ok('items' in report.topics);
  assert.deepEqual(JSON.parse(topicJson.stdout), report.topics.items[0]);
});

test('pf help here handles duplicate names, missing names with suggestions, and invalid kinds', { timeout: 30_000 }, async (t) => {
  const report = sampleReport();
  const st = await fakeStation(({ path }) => {
    if (path.startsWith('/host/here')) return { body: JSON.stringify(report) };
    return { status: 404, body: '404 page not found\n' };
  });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };

  const dup = await runPf(['help', 'here', 'agent', '代审'], env);
  assert.equal(dup.code, 1);
  assert.match(dup.stderr, /review-pr/);
  assert.match(dup.stderr, /review-pr-2/);

  const typo = await runPf(['help', 'here', 'agent', 'codr'], env);
  assert.equal(typo.code, 1);
  assert.match(typo.stderr, /coder/);

  const miss = await runPf(['help', 'here', 'workflow', 'zzzzz'], env);
  assert.equal(miss.code, 1);
  assert.match(miss.stderr, /develop/);
  assert.match(miss.stderr, /notes/);

  const badKind = await runPf(['help', 'here', 'agents', 'coder'], env);
  assert.equal(badKind.code, 2);
  assert.match(badKind.stderr, /agent.*skill.*workflow.*automation.*topic/);
});

test('pf help here preserves readable sections when one section reports an error', { timeout: 30_000 }, async (t) => {
  const report: HostHere = {
    ...sampleReport(),
    agents: { error: 'agents.json is unreadable' },
  };
  const st = await fakeStation(({ path }) => {
    if (path.startsWith('/host/here')) return { body: JSON.stringify(report) };
    return { status: 404, body: '404 page not found\n' };
  });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };

  const text = await runPf(['help', 'here'], env);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /agents\.json is unreadable/);
  assert.match(text.stdout, /AIHub default: polyforge, demo/);
  assert.match(text.stdout, /develop/);
  assert.match(text.stdout, /github-review-prs/);

  const json = await runPf(['help', 'here', '--json'], env);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).agents, { error: 'agents.json is unreadable' });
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
