import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVENT_DATA_MAX_BYTES } from '@polyforge/contract';
import { fakeStation, runPf } from '../helpers.ts';
import { deadSocketPath } from '../isolation.ts';

test('pf event send validates flags, forwards headers, and renders human and json output', async t => {
  const st = await fakeStation((req) => {
    const body = JSON.parse(req.body);
    if (body.id === 'dup-1') {
      return { body: JSON.stringify({ ok: true, topic: body.topic ?? 'default', id: body.id, deduped: true, mode: 'live' }) };
    }
    if (req.headers['x-pf-automation-run'] === 'trial-run') {
      return { body: JSON.stringify({ ok: true, topic: body.topic ?? 'default', id: body.id, deduped: false, mode: 'trial' }) };
    }
    return {
      body: JSON.stringify({
        ok: true,
        eventId: 'evt_1',
        topic: body.topic ?? 'default',
        id: body.id,
        deduped: false,
        mode: 'live',
        noListener: true,
      }),
    };
  });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };

  const sent = await runPf(['event', 'send', '--topic', 'github.review', '--id', 'pr-1', '--title', 'Fix login', '--data', '{"url":"https://x"}'], env);
  assert.equal(sent.code, 0, sent.stderr);
  assert.equal(sent.stdout, 'sent evt_1 github.review pr-1 (no listener)\n');
  assert.equal(st.seen.length, 1);
  assert.equal(st.seen[0]!.method, 'POST');
  assert.equal(st.seen[0]!.path, '/event/send');
  assert.deepEqual(JSON.parse(st.seen[0]!.body), {
    topic: 'github.review',
    id: 'pr-1',
    title: 'Fix login',
    data: { url: 'https://x' },
  });

  const dup = await runPf(['event', 'send', '--id', 'dup-1', '--title', 'Again'], env);
  assert.equal(dup.code, 0, dup.stderr);
  assert.equal(dup.stdout, 'deduped default dup-1\n');

  const trial = await runPf(
    ['event', 'send', '--id', 'pr-2', '--title', 'Trial', '--json'],
    { ...env, PF_AUTOMATION_RUN: 'trial-run' },
  );
  assert.equal(trial.code, 0, trial.stderr);
  assert.deepEqual(JSON.parse(trial.stdout), { ok: true, topic: 'default', id: 'pr-2', deduped: false, mode: 'trial' });
  assert.equal(st.seen.at(-1)?.headers['x-pf-automation-run'], 'trial-run');
});

test('pf event send rejects invalid inputs, oversized data, task env, and unreachable daemon with non-zero exit', async t => {
  const st = await fakeStation(() => ({ status: 403, body: JSON.stringify({ code: 'DAEMON-403', detail: 'refused' }) }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };

  for (const args of [
    ['event'],
    ['event', 'unknown'],
    ['event', 'send', '--title', 'no id'],
    ['event', 'send', '--id', '1'],
    ['event', 'send', '--topic', 'bad topic', '--id', '1', '--title', 't'],
    ['event', 'send', '--id', '1', '--title', 't', '--data', '{not-json'],
    ['event', 'send', '--id', '1', '--title', 't', '--data', JSON.stringify({ big: 'x'.repeat(EVENT_DATA_MAX_BYTES) })],
  ]) {
    const res = await runPf(args, env);
    assert.notEqual(res.code, 0, args.join(' '));
  }
  assert.equal(st.seen.length, 0);

  const taskRefused = await runPf(
    ['event', 'send', '--id', '1', '--title', 't'],
    { ...env, PF_TASK_ID: 'tsk_1', PF_DAEMON_ID: 'm-test' },
  );
  assert.notEqual(taskRefused.code, 0);
  assert.match(taskRefused.stderr, /DAEMON-403/);
  assert.equal(st.seen.length, 0);

  const serverRefused = await runPf(['event', 'send', '--id', '1', '--title', 't'], env);
  assert.notEqual(serverRefused.code, 0);
  assert.match(serverRefused.stderr, /DAEMON-403/);

  const offline = await runPf(['event', 'send', '--id', '1', '--title', 't'], { PF_DAEMON_SOCKET: deadSocketPath() });
  assert.notEqual(offline.code, 0);
});
