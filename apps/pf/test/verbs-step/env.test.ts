// `pf step env deploy <env>`: one env.deploy call naming the environment only; ok and skipped exit 0, a failed run
// exits 1, every outcome printed with the redacted tail; a shared environment another run holds is asked again until
// half the call bound, then exit 75; --json prints the answer as is.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStation, runPf, type Seen } from '../helpers.ts';

const T = { timeout: 30_000 };

async function withStation(answers: (verb: string, args: Record<string, unknown>) => string, fn: (env: Record<string, string>, calls: () => { verb: string; args: unknown }[]) => Promise<void>) {
  const st = await fakeStation((req: Seen) => {
    const c = JSON.parse(req.body || '{}') as { verb?: string; args?: Record<string, unknown> };
    return { body: answers(c.verb ?? '', c.args ?? {}) };
  });
  try {
    await fn({ PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: st.socket }, () => st.seen.map((s) => JSON.parse(s.body) as { verb: string; args: unknown }));
  } finally {
    await st.close();
  }
}

const answer = (result: string, detail: string, tail = '') =>
  JSON.stringify({ env: 'dev', kind: 'personal', repo: 'app', commit: 'c0ffee1234567890', result, step: 'deploy', exit: result === 'ok' ? 0 : 1, detail, log_tail: tail, evidence: 'recorded on p#1 (attrs env_deploy)' });

test('pf step env deploy: one call naming the environment; ok exits 0 with the evidence and the tail', T, async () => {
  await withStation(() => answer('ok', 'deploy passed', '== deploy\ndeploying with [masked credential]\n'), async (env, calls) => {
    const r = await runPf(['step', 'env', 'deploy', 'dev'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(calls(), [{ verb: 'env.deploy', args: { env: 'dev' } }]);
    assert.equal(r.stdout, 'env dev (personal) at c0ffee123456: ok: deploy passed\nevidence recorded on p#1 (attrs env_deploy)\n--- output (tail, redacted)\n== deploy\ndeploying with [masked credential]\n');
  });
});

test('pf step env deploy: skipped exits 0, failed exits 1; --json prints the answer', T, async () => {
  await withStation(() => answer('skipped', 'env dev is not configured on this host (machine m-test), skipped: missing credential T'), async (env) => {
    const r = await runPf(['step', 'env', 'deploy', 'dev'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^env dev \(personal\) at c0ffee123456: skipped: env dev is not configured on this host/);
  });
  await withStation(() => answer('failed', 'deploy exited 1'), async (env) => {
    const r = await runPf(['step', 'env', 'deploy', 'dev'], env);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /: failed: deploy exited 1\n/);
    const j = await runPf(['--json', 'step', 'env', 'deploy', 'dev'], env);
    assert.equal(j.code, 1);
    assert.equal(JSON.parse(j.stdout).result, 'failed');
  });
});

test('pf step env deploy: busy is asked again until half the call bound, then exit 75', T, async () => {
  await withStation(() => answer('busy', 'env dev (p) is held by machine m-other until 10:00'), async (env, calls) => {
    const r = await runPf(['step', 'env', 'deploy', 'dev'], { ...env, BASH_MAX_TIMEOUT_MS: '2000' });
    assert.equal(r.code, 75, r.stderr);
    assert.ok(calls().length >= 2, `asked ${calls().length} time(s)`);
    assert.match(r.stderr, /pf step env deploy: env dev \(p\) is held by machine m-other until 10:00/);
    assert.match(r.stderr, /still held after 1 s — run the same line again/);
  });
});

test('pf step env without deploy <env> is refused before any call', T, async () => {
  await withStation(() => '{}', async (env, calls) => {
    for (const args of [['step', 'env'], ['step', 'env', 'deploy'], ['step', 'env', 'list', 'dev'], ['step', 'env', 'deploy', 'a', 'b']]) {
      const r = await runPf(args, env);
      assert.equal(r.code, 1, args.join(' '));
      assert.match(r.stderr, /pf step env deploy <env>/);
    }
    assert.deepEqual(calls(), []);
  });
});
