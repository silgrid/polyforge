import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { api } from '@polyforge/contract/host';
import { heartbeatLoop, liveDrain, liveKey } from '../../src/cells/index.ts';
import { tempDir, testHubContext } from './harness.ts';
import { setHeartbeatEvery, waitFor } from './helpers-b.ts';

const T = { timeout: 30_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function liveHub(t: Parameters<typeof tempDir>[0], every: number, debounceMs: number, watchEveryMs: number) {
  const tc = testHubContext({ dataDir: tempDir(t), machineID: 'm-live' });
  setHeartbeatEvery(tc.core, every);
  tc.core.liveTiming = { debounceMs, watchEveryMs };
  const at: number[] = [];
  tc.hub.heartbeatAnswer = async () => {
    at.push(Date.now());
    return { registered: false, machine_id: 'm-live', operator_id: 'usr_1' };
  };
  const ac = new AbortController();
  let loop: Promise<void> | null = null;
  const start = () => {
    loop = heartbeatLoop(tc.core, ac.signal);
  };
  t.after(async () => {
    ac.abort();
    await loop;
  });
  return { ...tc, at, start };
}

const job = (wi: string, state: string, step = ''): api.MachineLiveJob => {
  const j: api.MachineLiveJob = { wi, state, throttled: false };
  if (step !== '') j.step = step;
  return j;
};

test('the first beat carries the summary, and an unchanged one brings no beat forward', T, async (t) => {
  const c = liveHub(t, 60_000, 40, 5);
  c.rt.liveJobs = [job('wi_a', 'running', 'build')];
  c.rt.hostPauseRefusal = null;
  c.start();
  await waitFor('the first beat', 3_000, () => c.hub.beats.length >= 1);
  const live = c.hub.beats[0]!.live!;
  assert.deepEqual(live.jobs, [job('wi_a', 'running', 'build')]);
  assert.deepEqual(live.slots, { max: 4, busy: 0, pending: 0, tasks_max: 2, tasks_busy: 0 });
  assert.equal(live.drain, '');
  assert.ok(!Number.isNaN(Date.parse(live.as_of)) && live.as_of.endsWith('Z'), `as_of is RFC 3339: ${live.as_of}`);
  await sleep(300);
  assert.equal(c.hub.beats.length, 1, 'an unchanged summary sends no early beat');
  c.rt.liveJobs = [job('wi_a', 'running', 'review')];
  await waitFor('the early beat', 3_000, () => c.hub.beats.length >= 2);
  const gap = c.at[1]! - c.at[0]!;
  assert.ok(gap >= 35, `the early beat waited the debounce after the previous beat (${gap} ms)`);
  assert.ok(gap < 5_000, `the early beat did not wait the 60 s cadence (${gap} ms)`);
});

test('a job\'s state or step change sends one early beat carrying it; a field outside the key does not', T, async (t) => {
  const c = liveHub(t, 60_000, 30, 5);
  c.rt.liveJobs = [job('wi_a', 'claiming')];
  c.start();
  await waitFor('the first beat', 3_000, () => c.hub.beats.length >= 1);
  const steps: [string, () => void, (l: api.MachineLive) => boolean][] = [
    ['running', () => (c.rt.liveJobs = [job('wi_a', 'running')]), (l) => l.jobs![0]!.state === 'running'],
    ['step', () => (c.rt.liveJobs = [job('wi_a', 'running', 'build')]), (l) => l.jobs![0]!.step === 'build'],
    ['paused', () => (c.rt.liveJobs = [job('wi_a', 'paused', 'build')]), (l) => l.jobs![0]!.state === 'paused'],
    ['resumed', () => (c.rt.liveJobs = [job('wi_a', 'running', 'build')]), (l) => l.jobs![0]!.state === 'running'],
    ['ended', () => (c.rt.liveJobs = []), (l) => (l.jobs ?? []).length === 0],
  ];
  for (const [what, change, carried] of steps) {
    const before = c.hub.beats.length;
    change();
    await waitFor(`the early beat after "${what}"`, 3_000, () => c.hub.beats.length > before);
    assert.ok(carried(c.hub.beats.at(-1)!.live!), `the beat after "${what}" carries it`);
    await sleep(120);
    assert.equal(c.hub.beats.length, before + 1, `one change, one early beat ("${what}")`);
  }
  const before = c.hub.beats.length;
  c.rt.liveJobs = [{ ...job('wi_b', 'running', 'review'), harness: 'claude' }];
  await waitFor('the new job\'s beat', 3_000, () => c.hub.beats.length > before);
  await sleep(60);
  const n = c.hub.beats.length;
  c.rt.liveJobs = [{ ...job('wi_b', 'running', 'review'), harness: 'claude', throttled: true, model: 'm2' }];
  await sleep(200);
  assert.equal(c.hub.beats.length, n, 'a change outside the key sends no early beat');
});

test('a question asked or answered brings the next heartbeat forward; a host still starting says nothing of them', T, async (t) => {
  const c = liveHub(t, 60_000, 30, 5);
  const sent = () => c.hub.beats.map((beat) => beat.questions);
  c.start();
  await waitFor('the first beat', 3_000, () => c.hub.beats.length >= 1);
  const asked = [{ id: 'q1', work_item: 'wi_a', text: 'A or B?', options: ['A', 'B'] }];
  c.rt.questions = asked;
  await waitFor('the beat with the question', 3_000, () => c.hub.beats.length >= 2);
  c.rt.questions = [];
  await waitFor('the beat once it is answered', 3_000, () => c.hub.beats.length >= 3);
  assert.deepEqual(sent(), [null, asked, []]);
});

test('the state of a letter changing sends a beat', T, async (t) => {
  const c = liveHub(t, 60_000, 30, 5), since = '2026-12-29T00:00:00Z', letter = { id: 'msg_1', state: 'queued', since };
  c.start();
  await waitFor('the first beat', 3_000, () => c.hub.beats.length >= 1);
  assert.ok(!('letters' in c.hub.beats[0]!.live!) && !('agents' in c.hub.beats[0]!.live!));
  c.rt.agents = [{ id: 's1', state: 'busy', since }];
  await waitFor('the beat of a session', 3_000, () => c.hub.beats.length >= 2);
  c.rt.letters = [letter];
  await waitFor('the beat of a letter', 3_000, () => c.hub.beats.length >= 3);
  c.rt.letters = [{ ...letter, state: 'working' }];
  await waitFor('the beat of its new state', 3_000, () => c.hub.beats.length >= 4);
  assert.deepEqual(c.hub.beats.slice(1).map(({ live }) => [live!.agents?.[0]?.state, live!.letters?.[0]?.state]),
    [['busy', undefined], ['busy', 'queued'], ['busy', 'working']]);
  c.rt.letters = [{ ...letter, state: 'working', said: '在看', tools: 3, command: since }];
  await sleep(200);
  assert.equal(c.hub.beats.length, 4, 'what it said and did waits for the next beat');
});

test('a harness reported after the running step brings the next heartbeat forward', T, async (t) => {
  const c = liveHub(t, 60_000, 30, 5);
  const running = job('wi_a', 'running', 'fix');
  c.rt.liveJobs = [running];
  c.start();
  await waitFor('running step sent before dispatch', 3_000, () => c.hub.beats.length >= 1);
  assert.deepEqual(c.hub.beats.at(-1)!.live!.jobs, [running]);

  const dispatched = { ...running, harness: 'pi' };
  c.rt.liveJobs = [dispatched];
  await waitFor('early beat with the harness', 3_000, () => c.hub.beats.length >= 2);
  assert.deepEqual(c.hub.beats.at(-1)!.live!.jobs, [dispatched]);
});

test('10 jobs switching all the time: beats stay at least the debounce apart — at most window/debounce + window/cadence + 1', T, async (t) => {
  const debounce = 50;
  const every = 500;
  const c = liveHub(t, every, debounce, 2);
  let flip = 0;
  const churn = setInterval(() => {
    flip++;
    c.rt.liveJobs = Array.from({ length: 10 }, (_, i) => job(`wi_${i}`, (flip + i) % 2 === 0 ? 'running' : 'recovering', `s${flip % 3}`));
  }, 1);
  t.after(() => clearInterval(churn));
  c.start();
  await waitFor('the first beat', 3_000, () => c.hub.beats.length >= 1);
  const from = c.at.length;
  const t0 = Date.now();
  await sleep(1_500);
  const window = Date.now() - t0;
  const beats = c.at.slice(from);
  clearInterval(churn);
  const bound = Math.floor(window / debounce) + Math.floor(window / every) + 1;
  assert.ok(beats.length <= bound, `${beats.length} beats in ${window} ms (bound ${bound})`);
  assert.ok(beats.length >= 5, `the churn did bring beats forward (${beats.length})`);
  for (let i = 1; i < beats.length; i++) {
    assert.ok(beats[i]! - beats[i - 1]! >= debounce - 5, `beats ${i - 1}→${i} are ${beats[i]! - beats[i - 1]!} ms apart (≥ ${debounce})`);
  }
});

test('an unreadable summary never holds the liveness beat back: the beat goes without live and the log says why', T, async (t) => {
  const c = liveHub(t, 25, 5, 2);
  c.start();
  await waitFor('the first beat', 3_000, () => c.hub.beats.length >= 1);
  c.rt.liveFail = new Error('execution.json torn');
  const n = c.hub.beats.length;
  await waitFor('beats go on', 3_000, () => c.hub.beats.length >= n + 2);
  assert.equal(c.hub.beats.at(-1)!.live, undefined);
  assert.ok(c.rt.logs.includes('daemon: heartbeat live summary unreadable (the beat goes without it): execution.json torn'), c.rt.logs.join('\n'));
});

test('no early beat cuts a failure backoff short', T, async (t) => {
  const c = liveHub(t, 40, 5, 2);
  c.start();
  await waitFor('the first beat', 3_000, () => c.hub.beats.length >= 1);
  c.hub.heartbeatAnswer = async () => {
    c.at.push(Date.now());
    throw new Error('aihub down');
  };
  const n = c.at.length;
  let flip = 0;
  const churn = setInterval(() => (c.rt.liveJobs = [job('wi_a', flip++ % 2 === 0 ? 'running' : 'paused')]), 1);
  t.after(() => clearInterval(churn));
  await sleep(400);
  clearInterval(churn);
  const fails = c.at.slice(n);
  assert.ok(fails.length <= 4, `failed beats in 400 ms: ${fails.length}`);
  for (let i = 1; i < fails.length; i++) assert.ok(fails[i]! - fails[i - 1]! >= 70, `gap ${fails[i]! - fails[i - 1]!} ms`);
});

test('liveKey keys each job by (wi, state, step, harness, public) in a stable order; liveDrain names the Cell\'s drain', T, () => {
  const a = [job('wi_b', 'running', 'x'), job('wi_a', 'paused', 'y')];
  const b = [{ ...job('wi_a', 'paused', 'y'), model: 'm', throttled: true }, job('wi_b', 'running', 'x')];
  assert.equal(liveKey(a), liveKey(b), 'order and fields outside the key do not move it');
  assert.notEqual(liveKey(a), liveKey([job('wi_b', 'running', 'x'), job('wi_a', 'paused', 'z')]));
  assert.notEqual(liveKey([job('wi_a', 'running')]), liveKey([{ ...job('wi_a', 'running'), public: true }]));
  assert.equal(liveKey([]), '');

  const tc = testHubContext({ dataDir: '/nonexistent-live-drain' });
  assert.equal(liveDrain(tc.core), '');
  tc.rt.hostPauseRefusal = new Error('this Host is paused');
  assert.equal(liveDrain(tc.core), 'upgrade');
  tc.core.pendingServer = 'http://next:8420';
  assert.equal(liveDrain(tc.core), 'connection', 'a pending connection change drains the Cell first');
});
