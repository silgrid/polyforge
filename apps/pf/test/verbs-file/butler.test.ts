// butler.test.ts — `pf file create` run by the butler (PF_ACTOR=butler): its source, and the rules a ticket filed
// straight to ready keeps (the lane list, the idempotency key, the primary host); the verbs the butler leaves to a
// person.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkButlerReady, readyLanesOf } from '../../src/verbs/file/butler.ts';
import { runPf, scratch, startStation } from './helpers.ts';
import { PfError } from '@polyforge/kernel';

const T = { timeout: 20_000 };
const noIndex = { status: 200, body: '{"profiles":[],"index":[]}' };
const created = { status: 201, body: JSON.stringify({ id: 'wi_b', slug: 'pf-9', project: 'polyforge', status: 'ready', goal: 'g', updated_at: 't1' }) };

async function station(dir: string, primary: string) {
  const filed: string[] = [];
  const me = async () => Buffer.from(JSON.stringify({ id: 'usr_1', display_name: 'owner', primary_machine_id: primary }));
  const st = await startStation(dir, {
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/work-items': async ({ body }) => {
      const req = JSON.parse(body);
      if (req.status === 'ready') {
        try { await checkButlerReady({ me }, 'm-here', join(dir, 'ws'), req.project, req.bundle_name ?? '', req.idempotency_key ?? ''); }
        catch (error) {
          if (!(error instanceof PfError)) throw error;
          return { status: error.httpStatus, body: JSON.stringify(error.toAPIError()) };
        }
      }
      filed.push(body);
      return req.status === 'ready' ? created : { ...created, body: JSON.stringify({ ...JSON.parse(created.body), status: 'draft' }) };
    },
    'POST /analysis/enqueue': { status: 200, body: '{"state":"not_needed"}' },
  });
  return { ...st, filed };
}

const createBody = (st: Awaited<ReturnType<typeof station>>) => JSON.parse(st.filed.at(-1) ?? 'null');

test('the butler files with source butler; anyone else files no source (the station stamps ai), and --ready/--idem are the butler\'s', T, async () => {
  const sc = scratch();
  const st = await station(sc.dir, 'm-here');
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    let r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g'], { ...env, PF_ACTOR: 'butler', PF_BUTLER_TOKEN: 'test' });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(createBody(st).source, 'butler');
    r = await runPf(['file', 'create', '--project', 'polyforge', '--stdin'], env, { stdin: '{"goal":"g","source":"butler"}' });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(createBody(st).source, undefined, 'a body naming butler is not the butler');
    const before = st.seen.length;
    r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'integrate', '--ready', '--idem', 'k'], env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--ready and --idem are the butler's \(PF_ACTOR=butler\)/);
    assert.equal(st.seen.length, before, 'refused before any request');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('the butler\'s ready create: a listed lane, a key, the primary host — else refused before the create', T, async () => {
  const sc = scratch();
  mkdirSync(join(sc.ws, '.repo', 'app', '.polyforge'), { recursive: true });
  writeFileSync(join(sc.ws, '.repo', 'app', '.polyforge', 'butler.conf'), 'ready_lanes=integrate,rehearse\n');
  const butler = { ...sc.env, PF_ACTOR: 'butler', PF_BUTLER_TOKEN: 'test' };
  for (const [args, primary, want] of [
    [['--bundle', 'integrate', '--ready', '--idem', 'butler:integrate:b1'], 'm-here', null],
    [['--bundle', 'develop', '--ready', '--idem', 'k'], 'm-here', /files ready only on integrate, rehearse/],
    [['--bundle', 'integrate', '--ready'], 'm-here', /with --idem <key>/],
    [['--bundle', 'rehearse', '--ready', '--idem', 'k'], 'm-other', /this host \(m-here\) is not the primary host of owner \(m-other\)/],
  ] as const) {
    const st = await station(sc.dir, primary);
    try {
      const r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', ...args], { ...butler, PF_PROFILE: 'default', PF_BUTLER_PROJECT: 'polyforge', PF_DAEMON_SOCKET: st.socket });
      assert.deepEqual(st.seen.map(s => s.path), ['/aihub/api/v1/work-items']);
      if (want === null) {
        assert.equal(r.code, 0, r.stderr);
        const body = createBody(st);
        assert.deepEqual([body.status, body.source, body.idempotency_key, body.bundle_name], ['ready', 'butler', 'butler:integrate:b1', 'integrate']);
      } else {
        assert.equal(r.code, 1, r.stdout);
        assert.match(r.stderr, want);
        assert.equal(createBody(st), null, 'nothing filed');
      }
    } finally {
      await st.close();
    }
  }
  sc.cleanup();
});

test('a repository\'s .polyforge/butler.conf names the lanes the butler files ready; none declared, none', T, async () => {
  assert.deepEqual(readyLanesOf('# lanes\nready_lanes = integrate, nightly\n'), ['integrate', 'nightly']);
  assert.equal(readyLanesOf('other=1\n'), null);
  const sc = scratch();
  const bare = await station(sc.dir, 'm-here');
  try {
    const r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'integrate', '--ready', '--idem', 'k'], { ...sc.env, PF_ACTOR: 'butler', PF_BUTLER_TOKEN: 'test', PF_DAEMON_SOCKET: bare.socket });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /files ready no lane: no repository of polyforge declares ready_lanes=/);
    assert.equal(createBody(bare), null);
  } finally {
    await bare.close();
  }
  mkdirSync(join(sc.ws, '.repo', 'app', '.polyforge'), { recursive: true });
  writeFileSync(join(sc.ws, '.repo', 'app', '.polyforge', 'butler.conf'), 'ready_lanes=nightly\n');
  const st = await station(sc.dir, 'm-here');
  try {
    const env = { ...sc.env, PF_ACTOR: 'butler', PF_BUTLER_TOKEN: 'test', PF_DAEMON_SOCKET: st.socket };
    let r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'integrate', '--ready', '--idem', 'k'], env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /files ready only on nightly/);
    r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'nightly', '--ready', '--idem', 'k'], env);
    assert.equal(r.code, 0, r.stderr);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('the butler asks the project station to analyze drafts without reading host facts', T, async () => {
  const sc = scratch();
  const st = await station(sc.dir, 'm-here');
  try {
    const r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'develop'],
      { ...sc.env, PF_ACTOR: 'butler', PF_PROFILE: 'default', PF_BUTLER_PROJECT: 'polyforge', PF_BUTLER_TOKEN: 'test', PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(st.seen.map(s => s.path), ['/aihub/api/v1/work-items', '/analysis/enqueue']);
    assert.equal(createBody(st).source, 'butler');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('the butler is refused what a person runs: the hub\'s administration, config writes, the release, keys and users', T, async () => {
  const sc = scratch();
  try {
    const env = { ...sc.env, PF_ACTOR: 'butler', PF_BUTLER_TOKEN: 'test', PF_DAEMON_SOCKET: join(sc.dir, 'none.sock') };
    for (const argv of [['aihub', 'migrate'], ['config', 'set', 'x', 'y'], ['config', 'unset', 'x'], ['file', 'release', 'check'], ['api-keys', 'list'], ['users', 'list']]) {
      const r = await runPf(argv, env);
      assert.notEqual(r.code, 0, argv.join(' '));
      assert.match(r.stderr, /refused to the butler \(PF_ACTOR=butler\)/, `${argv.join(' ')}: ${r.stderr}`);
    }
    // not the butler: the same verb goes on
    const r = await runPf(['config', 'unset', 'x'], { ...sc.env, PF_DAEMON_SOCKET: join(sc.dir, 'none.sock') });
    assert.doesNotMatch(r.stderr, /refused to the butler/);
  } finally {
    sc.cleanup();
  }
});
