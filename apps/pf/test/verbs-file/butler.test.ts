// butler.test.ts — `pf file create` run by a ticket butler (PF_ACTOR=butler): its source and drafts only; the verbs
// the butler leaves to a person.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readyLanesOf } from '@polyforge/execution';
import { runPf, scratch, startStation } from './helpers.ts';

const T = { timeout: 20_000 };
const noIndex = { status: 200, body: '{"profiles":[],"index":[]}' };
const created = { status: 201, body: JSON.stringify({ id: 'wi_b', slug: 'pf-9', project: 'polyforge', status: 'draft', goal: 'g', updated_at: 't1' }) };

async function station(dir: string) {
  const filed: string[] = [];
  const st = await startStation(dir, {
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/work-items': async ({ body }) => { filed.push(body); return created; },
  });
  return { ...st, filed };
}

const createBody = (st: Awaited<ReturnType<typeof station>>) => JSON.parse(st.filed.at(-1) ?? 'null');

test('the butler files with source butler; anyone else files no source (the station stamps ai), and nobody files ready or by key', T, async () => {
  const sc = await scratch();
  const st = await station(sc.dir);
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    let r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g'], { ...env, PF_ACTOR: 'butler', PF_BUTLER_TOKEN: 'test' });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(createBody(st).source, 'butler');
    r = await runPf(['file', 'create', '--project', 'polyforge', '--stdin'], env, { stdin: '{"goal":"g","source":"butler"}' });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(createBody(st).source, undefined, 'a body naming butler is not the butler');
    const before = st.seen.length;
    for (const flag of [['--ready'], ['--idem', 'k']]) {
      r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'integrate', ...flag], { ...env, PF_ACTOR: 'butler', PF_BUTLER_TOKEN: 'test' });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /flag provided but not defined/);
    }
    assert.equal(st.seen.length, before, 'refused before any request');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('a repository\'s .polyforge/butler.conf names the lanes a schedule files ready; none declared, none', () => {
  assert.deepEqual(readyLanesOf('# lanes\nready_lanes = integrate, nightly\n'), ['integrate', 'nightly']);
  assert.equal(readyLanesOf('other=1\n'), null);
});

test('the butler files a draft without reading host facts', T, async () => {
  const sc = await scratch();
  const st = await station(sc.dir);
  try {
    const r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'develop'],
      { ...sc.env, PF_ACTOR: 'butler', PF_PROFILE: 'default', PF_BUTLER_PROJECT: 'polyforge', PF_BUTLER_TOKEN: 'test', PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(st.seen.map(s => s.path), ['/aihub/api/v1/work-items']);
    assert.equal(createBody(st).source, 'butler');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('the butler is refused what a person runs: the hub\'s administration, the release and feedback', T, async () => {
  const sc = await scratch();
  try {
    const env = { ...sc.env, PF_ACTOR: 'butler', PF_BUTLER_TOKEN: 'test', PF_DAEMON_SOCKET: join(sc.dir, 'none.sock') };
    for (const argv of [['aihub', 'migrate'], ['file', 'release', 'check'], ['feedback', 'preview']]) {
      const r = await runPf(argv, env);
      assert.notEqual(r.code, 0, argv.join(' '));
      assert.match(r.stderr, /refused to the butler \(PF_ACTOR=butler\)/, `${argv.join(' ')}: ${r.stderr}`);
    }
    // not the butler: the same verb goes on
    const r = await runPf(['file', 'release', 'check'], { ...sc.env, PF_DAEMON_SOCKET: join(sc.dir, 'none.sock') });
    assert.doesNotMatch(r.stderr, /refused to the butler/);
  } finally {
    sc.cleanup();
  }
});
