// selftest.test.ts — the replay's own tests (polyforge#286 dev.29 CR): normalization both ways, the output
// comparison, the fake engine, and a whole replay against fixtures/fake-pf.ts. Needs no Go and no TS pf.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareStream, jsonDiff, sameBody, samePath, segment } from './compare.ts';
import { FakeEngine } from './engine.ts';
import { parseGolden, type ReqRec } from './golden.ts';
import { ruleFor } from './known.ts';
import { fill, norm, type Layout } from './normalize.ts';
import { replayTest } from './replay.ts';
import { recordTest } from './record.ts';
import { GOLDEN_DIR, REPO_ROOT } from './suite.ts';
import { applyTreeDelta, syncTree, treeSockets } from './tree.ts';
import type { TreeEntry } from './golden.ts';

const T = { timeout: 30_000 };
const HERE = dirname(fileURLToPath(import.meta.url));

function layout(root = '/tmp/cr-x'): Layout {
  const randDirs = new Map<string, string>();
  return {
    hostPath: '/usr/local/bin:/usr/bin:/bin',
    repo: '/src/polyforge',
    tmpRoot: `${root}/T`,
    nnnRoot: `${root}/T/s0`,
    procHome: `${root}/H`,
    randDirs,
    makeRandDir: (p) => `${root}/X-${p}`,
    nowISO: '2026-12-04T08:00:00.000Z',
    now: new Date('2026-12-04T08:00:00.000Z'),
  };
}

describe('normalize', () => {
  test('fill swaps every placeholder for the replay value', T, () => {
    const L = layout();
    assert.equal(fill('<tmp>/001/xdg <tmp>/pf.sock', L), '/tmp/cr-x/T/s0/001/xdg /tmp/cr-x/T/pf.sock');
    assert.equal(fill('/tmp/pf-test-home-<n>/.local /tmp/pfp-<n>/s.sock', L), '/tmp/cr-x/H/.local /tmp/cr-x/X-pfp/s.sock');
    assert.equal(fill('<repo>/workflows <PATH> http://127.0.0.1:<port> <now>', L), '/src/polyforge/workflows /usr/local/bin:/usr/bin:/bin http://127.0.0.1:1 2026-12-04T08:00:00.000Z');
  });

  test('norm undoes fill (the recorder normalization, rule for rule)', T, () => {
    const L = layout();
    for (const s of ['<tmp>/001/xdg/polyforge/config.toml', '/tmp/pf-test-home-<n>/.local/share/polyforge', '/tmp/pfp-<n>/w17.sock', '<repo>/workflows/develop', 'PATH=<PATH>', 'dial 127.0.0.1:<port>']) {
      assert.equal(norm(fill(s, L), L), s);
    }
  });

  test('norm masks volatile values like record_test.go recNorm', T, () => {
    const L = layout();
    assert.equal(norm('{"sha256":"' + 'a'.repeat(64) + '"}', L), '{"sha256":"<sha256>"}');
    assert.equal(norm('disk 71% used (1.5 GiB of 2 GiB)', L), 'disk <usage>');
    assert.equal(norm('reclaimable 3 (12.5 MiB)', L), 'reclaimable 3 (<size>)');
    assert.equal(norm('/tmp/pfp123456/s.sock', L), '/tmp/pfp-<n>/s.sock');
  });

  test('a stamp within two days is <now> unless a fixture carries it', T, () => {
    const L = layout();
    assert.equal(norm('at 2026-12-03T10:00:00Z', L), 'at <now>');
    assert.equal(norm('at 2026-12-03T10:00:00Z', L, new Set(['2026-12-03T10:00:00Z'])), 'at 2026-12-03T10:00:00Z');
    assert.equal(norm('at 2026-11-11T00:00:00Z', L), 'at 2026-11-11T00:00:00Z');
  });
});

describe('compare', () => {
  test('JSON compares semantically: spacing, key order and escapes do not matter', T, () => {
    assert.equal(compareStream('stdout', '{\n  "a": 1,\n  "b": "\\u003cx\\u003e"\n}\n', '{"b":"<x>","a":1}\n'), null);
  });

  test('JSON values, null versus missing and array order do matter', T, () => {
    assert.match(compareStream('stdout', '{"a":[1,2]}\n', '{"a":[2,1]}\n') ?? '', /\$\.a\[0\]/);
    assert.match(compareStream('stdout', '{"a":null}\n', '{}\n') ?? '', /\$\.a: missing/);
    assert.match(compareStream('stdout', '{"a":[1]}\n', '{"a":[1,2]}\n') ?? '', /want 1 elements, got 2/);
    assert.match(jsonDiff({ a: 1 }, { a: '1' }) ?? '', /want number/);
  });

  test('text compares verbatim, the trailing newline included', T, () => {
    assert.match(compareStream('stdout', 'ok\n', 'ok') ?? '', /ends early/);
    assert.match(compareStream('stdout', 'a  b\n', 'a b\n') ?? '', /line 1/);
  });

  test('output mixing a JSON document and text lines is cut into segments', T, () => {
    const mixed = '{\n  "id": "key_1"\n}\nNOTE: shown once.\n';
    assert.deepEqual(segment(mixed).map((s) => s.kind), ['json', 'text', 'text']);
    assert.equal(compareStream('stdout', mixed, '{"id":"key_1"}\nNOTE: shown once.\n'), null);
    assert.equal(compareStream('stdout', '{"a":1}\n{"b":2}\n', '{"a": 1}\n{"b": 2}\n'), null);
  });

  test('a stderr envelope compares code, extra and detail', T, () => {
    const want = '{"code":"CORE-409","detail":"x","extra":{"n":1}}\n';
    assert.equal(compareStream('stderr', want, '{"detail":"x","code":"CORE-409","extra":{"n":1}}\n'), null);
    assert.match(compareStream('stderr', want, '{"code":"CORE-410","detail":"x","extra":{"n":1}}\n') ?? '', /envelope code/);
    assert.match(compareStream('stderr', want, '{"code":"CORE-409","detail":"y","extra":{"n":1}}\n') ?? '', /envelope detail/);
    assert.match(compareStream('stderr', want, '{"code":"CORE-409","detail":"x","extra":{"n":2}}\n') ?? '', /envelope extra/);
  });

  test('a request matches on its target (query as a multiset) and its body (JSON semantically)', T, () => {
    assert.ok(samePath('/a?x=1&y=2', '/a?y=2&x=1'));
    assert.ok(samePath('/a?q=flaky+build', '/a?q=flaky%20build'));
    assert.ok(!samePath('/a?x=1', '/a?x=2'));
    assert.ok(sameBody('{"a":1,"b":2}', '{"b":2,"a":1}'));
    assert.ok(!sameBody('{"a":1}', '{"a":2}'));
  });
});

function rec(over: Partial<ReqRec>): ReqRec {
  return { kind: 'daemon', test: 'T', run: 1, seq: 1, method: 'GET', path: '/status', headers: {}, body: '', status: 200, response_headers: { 'Content-Type': 'application/json' }, response: '{}', ...over };
}

function send(socketPath: string, method: string, path: string, body = '', headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('fake engine', () => {
  const io = { fill: (s: string) => s, norm: (s: string) => s };

  test('answers recorded requests in any order, each once', T, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cr-eng-'));
    try {
      const eng = new FakeEngine([rec({ seq: 1, path: '/a', response: '{"n":1}' }), rec({ seq: 2, method: 'POST', path: '/b', body: '{"x":1}', status: 409, response: '{"code":"CORE-409"}' })], io);
      await eng.listen(join(dir, 's.sock'));
      const b = await send(join(dir, 's.sock'), 'POST', '/b', '{ "x": 1 }');
      const a = await send(join(dir, 's.sock'), 'GET', '/a');
      await eng.close();
      assert.deepEqual([a, b], [{ status: 200, body: '{"n":1}' }, { status: 409, body: '{"code":"CORE-409"}' }]);
      assert.deepEqual(eng.problems, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the body picks among requests to the same target', T, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cr-eng-'));
    try {
      const eng = new FakeEngine([rec({ seq: 1, method: 'POST', path: '/b', body: '{"x":1}', response: 'one' }), rec({ seq: 2, method: 'POST', path: '/b', body: '{"x":2}', response: 'two' })], io);
      await eng.listen(join(dir, 's.sock'));
      const two = await send(join(dir, 's.sock'), 'POST', '/b', '{"x":2}');
      const one = await send(join(dir, 's.sock'), 'POST', '/b', '{"x":1}');
      await eng.close();
      assert.deepEqual([one.body, two.body], ['one', 'two']);
      assert.deepEqual(eng.problems, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an unrecorded request, a second use and a request never made are failures', T, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cr-eng-'));
    try {
      const eng = new FakeEngine([rec({ seq: 1, path: '/a' }), rec({ seq: 2, path: '/never' })], io);
      await eng.listen(join(dir, 's.sock'));
      await send(join(dir, 's.sock'), 'GET', '/a');
      const again = await send(join(dir, 's.sock'), 'GET', '/a');
      await eng.close();
      assert.equal(again.status, 599);
      assert.equal(eng.problems.length, 2);
      assert.match(eng.problems[0] ?? '', /unrecorded request: GET \/a/);
      assert.match(eng.problems[1] ?? '', /never made: GET \/never/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the recorded X-PF headers must come along', T, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cr-eng-'));
    try {
      const eng = new FakeEngine([rec({ headers: { 'X-Pf-Profile': 'alpha' } })], io);
      await eng.listen(join(dir, 's.sock'));
      await send(join(dir, 's.sock'), 'GET', '/status', '', { 'X-PF-Profile': 'default', 'X-PF-User': 'u' });
      await eng.close();
      assert.match(eng.problems.join('\n'), /header x-pf-profile: want "alpha", got "default"/);
      assert.match(eng.problems.join('\n'), /unexpected header x-pf-user/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('rules', () => {
  const run = (argv: string[], stdout = '') => ({ kind: 'run' as const, test: 'T', run: 1, seq: 1, argv, stdin: '', env: {}, files: {}, exit: 0, stdout, stderr: '' });

  test('the recording shows which runs cannot replay', T, () => {
    assert.match(ruleFor(run(['--json', 'doctor'], '{"checks":[{"name":"disk watermark"}]}'))?.why ?? '', /host-dependent/);
    assert.equal(ruleFor(run(['daemon']))?.exec, false);
    assert.match(ruleFor(run(['step', 'remember', '@<tmp>/002/body.md']))?.why ?? '', /@file/);
    assert.equal(ruleFor({ ...run(['step', 'remember', '@<tmp>/002/body.md']), tree: { '<tmp>/002/body.md': { t: 'f', m: 420, c: 'x' } } }), undefined);
    assert.equal(ruleFor(run(['--json', 'queue'])), undefined);
  });
});

/** A two-run recording fake-pf.ts can satisfy. */
function fakeGolden(stdout1: string, dropEcho = false): string {
  const lines: object[] = [
    { kind: 'daemon', test: 'TestFake', run: 1, seq: 1, method: 'GET', path: '/profiles', headers: {}, body: '', status: 200, response_headers: {}, response: '{"profiles":[],"index":[]}' },
    {
      kind: 'daemon', test: 'TestFake', run: 1, seq: 2, method: 'POST', path: '/echo', headers: { 'Content-Type': 'application/json', 'X-Pf-Profile': 'default' },
      body: '{"word":"world"}', status: 200, response_headers: { 'Content-Type': 'application/json' }, response: '{"echo":"world","dir":"<tmp>/001"}',
    },
    {
      kind: 'run', test: 'TestFake', run: 1, seq: 3, argv: ['echo', 'world'], stdin: '',
      env: { PF_DAEMON_SOCKET: '<tmp>/001/polyforge.sock', XDG_CONFIG_HOME: '<tmp>/002/xdg' },
      files: { '<tmp>/002/xdg/polyforge/config.toml': '[hub.default]\nserver = "http://127.0.0.1:<port>"\n' }, exit: 0, stdout: stdout1, stderr: '',
    },
    { kind: 'run', test: 'TestFake', run: 2, seq: 4, argv: ['fail'], stdin: '', env: {}, files: {}, exit: 1, stdout: '', stderr: '{"code":"CORE-409","detail":"refused at <tmp>/004"}\n' },
  ];
  return lines.filter((_, i) => !(dropEcho && i === 1)).map((l) => JSON.stringify(l)).join('\n') + '\n';
}

describe('a whole replay against fake-pf', () => {
  const pf = `'${process.execPath}' '${join(HERE, 'fixtures', 'fake-pf.ts')}'`;
  const opt = { pf, repo: '/nonexistent-repo', hostPath: process.env.PATH ?? '', runTimeoutMs: 20_000 };
  const good = '200 {"echo":"world","dir":"<tmp>/001"}\n[hub.default]\nserver = "http://127.0.0.1:<port>"\nhome <tmp>/003\n';

  test('the recorded runs pass', T, async () => {
    const r = await replayTest(parseGolden('TestFake', 'mem', fakeGolden(good)), opt);
    assert.equal(r.status, 'pass', JSON.stringify(r.runs.map((x) => x.problems)));
  });

  test('a broken expectation turns the test red', T, async () => {
    const r = await replayTest(parseGolden('TestFake', 'mem', fakeGolden(good.replace('world', 'WORLD'))), opt);
    assert.equal(r.status, 'fail');
    assert.match(r.runs[0]?.problems.join('\n') ?? '', /stdout line 1/);
  });

  test('a deleted recorded request turns the test red', T, async () => {
    const r = await replayTest(parseGolden('TestFake', 'mem', fakeGolden(good, true)), opt);
    assert.equal(r.status, 'fail');
    assert.match(r.runs[0]?.problems.join('\n') ?? '', /unrecorded request: POST \/echo/);
  });

  test('a run the facts skip is reported with its reason', T, async () => {
    const r = await replayTest(parseGolden('TestFake', 'mem', fakeGolden(good.replace('world', 'WORLD'))), opt, { skipRuns: new Map([[1, { why: 'because', exec: true }]]) });
    assert.equal(r.status, 'pass');
    assert.deepEqual(r.runs.map((x) => [x.status, x.reason]), [['skipped', 'because'], ['pass', undefined]]);
  });
});

/**
 * A two-run recording in the extended format (record_test.go: environ, cwd, tree as a delta, socket) that
 * `fake-pf tree` can satisfy: run 2 changes the lane file and drops the symlink; neither run had out.txt.
 */
const laneText = (id: string) => `---\nformat: 1\nlane: a\nsummary: test\nsteps: [{id: ${id}, run: tool:sync}]\n---\n# Sync\n`;

function treeGolden(mut: (lines: Record<string, unknown>[]) => void = () => {}): string {
  const sock = '/tmp/pfp-<n>/h.sock';
  const environ = { HOME: '<tmp>/002', XDG_CONFIG_HOME: '', PF_DAEMON_SOCKET: sock, PF_PROFILE: 'alpha', PATH: '<PATH>', TMPDIR: '<tmp>' };
  const profiles = (run: number, seq: number) => ({
    kind: 'daemon', test: 'TestTree', run, seq, socket: sock, method: 'GET', path: '/profiles', headers: {}, body: '', status: 200, response_headers: {}, response: '{"index":[]}',
  });
  const out = (id: string, link: string) => `cwd <tmp>/001/ws\nlane ${JSON.stringify(laneText(id))}\nlink ${link}\nout absent\nprofile alpha\nprofiles 200 {"index":[]}\n`;
  const lines: Record<string, unknown>[] = [
    profiles(1, 1),
    {
      kind: 'run', test: 'TestTree', run: 1, seq: 2, argv: ['tree'], stdin: '', env: {}, files: {}, environ, cwd: '<tmp>/001/ws',
      tree: {
        '<tmp>/001': { t: 'd', m: 493 },
        '<tmp>/001/ws': { t: 'd', m: 493 },
        '<tmp>/001/ws/lanes/a/LANE.md': { t: 'f', m: 420, c: laneText('first') },
        '<tmp>/001/ws/cur': { t: 'l', to: 'lanes/a' },
        '<tmp>/002': { t: 'd', m: 448 },
        '/tmp/pfp-<n>': { t: 'd', m: 448 },
        '/tmp/pfp-<n>/h.sock': { t: 's' },
      },
      tree_after: { '<tmp>/001/ws/out.txt': { t: 'f', m: 420, c: 'x' } },
      exit: 0, stdout: out('first', 'lanes/a'), stderr: '',
    },
    profiles(2, 3),
    {
      kind: 'run', test: 'TestTree', run: 2, seq: 4, argv: ['tree'], stdin: '', env: {}, files: {}, environ, cwd: '<tmp>/001/ws',
      tree: { '<tmp>/001/ws/lanes/a/LANE.md': { t: 'f', m: 420, c: laneText('x') } }, tree_gone: ['<tmp>/001/ws/cur', '<tmp>/001/ws/out.txt'],
      tree_after: { '<tmp>/001/ws/out.txt': { t: 'f', m: 420, c: 'x' } },
      exit: 0, stdout: out('x', '-'), stderr: '',
    },
  ];
  mut(lines);
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

describe('a replay of the extended recording (tree, cwd, environ, socket)', () => {
  const pf = `'${process.execPath}' '${join(HERE, 'fixtures', 'fake-pf.ts')}'`;
  const opt = { pf, repo: '/nonexistent-repo', hostPath: process.env.PATH ?? '', runTimeoutMs: 20_000 };
  const replay = (text: string) => replayTest(parseGolden('TestTree', 'mem', text), opt);
  const problems = (r: Awaited<ReturnType<typeof replay>>) => r.runs.flatMap((x) => x.problems).join('\n');

  test('each run starts from its recorded tree, cwd and environ, served on its recorded socket', T, async () => {
    const r = await replay(treeGolden());
    assert.equal(r.status, 'pass', problems(r));
    assert.deepEqual(r.runs.map((x) => x.status), ['pass', 'pass']);
  });

  test('a broken tree entry turns the run red', T, async () => {
    const r = await replay(treeGolden((l) => ((l[1]?.tree as Record<string, object>)['<tmp>/001/ws/lanes/a/LANE.md'] = { t: 'f', m: 420, c: laneText('y') })));
    assert.equal(r.status, 'fail');
    assert.match(problems(r), /stdout line 2/);
  });

  test('a broken cwd turns the run red', T, async () => {
    const r = await replay(treeGolden((l) => ((l[3] as { cwd: string }).cwd = '<tmp>/001')));
    assert.equal(r.status, 'fail');
    assert.equal(r.runs[0]?.status, 'pass');
    assert.match(r.runs[1]?.problems.join('\n') ?? '', /stdout|exit/);
  });

  test('a request recorded on another socket turns the run red', T, async () => {
    const r = await replay(treeGolden((l) => ((l[0] as { socket: string }).socket = '/tmp/pfp-<n>/other.sock')));
    assert.equal(r.status, 'fail');
    assert.match(r.runs[0]?.problems.join('\n') ?? '', /unrecorded request: GET \/profiles/);
    assert.match(r.runs[0]?.problems.join('\n') ?? '', /never made: GET \/profiles/);
  });

  test('a write the recorded run did not make, or made otherwise, turns the run red', T, async () => {
    const other = await replay(treeGolden((l) => ((l[1] as { tree_after: Record<string, object> }).tree_after = { '<tmp>/001/ws/out.txt': { t: 'f', m: 420, c: 'y' } })));
    assert.equal(other.status, 'fail');
    assert.match(other.runs[0]?.problems.join('\n') ?? '', /write <tmp>\/001\/ws\/out\.txt: .*want "y", got "x"/);
    const none = await replay(treeGolden((l) => delete (l[1] as { tree_after?: object }).tree_after));
    assert.equal(none.status, 'pass', 'a recording without tree_after checks no writes');
    const unmade = await replay(treeGolden((l) => ((l[1] as { tree_after: object }).tree_after = {})));
    assert.match(unmade.runs[0]?.problems.join('\n') ?? '', /write <tmp>\/001\/ws\/out\.txt: the recorded run left none/);
  });

  test('a broken environ turns the run red', T, async () => {
    const r = await replay(treeGolden((l) => ((l[1] as { environ: Record<string, string> }).environ = { ...(l[1] as { environ: Record<string, string> }).environ, PF_PROFILE: 'beta' })));
    assert.equal(r.status, 'fail');
    assert.match(r.runs[0]?.problems.join('\n') ?? '', /stdout line 5/);
  });
});

describe('tree', () => {
  test('a run\'s tree is synced exactly: its entries written, what else lies under its roots removed', T, () => {
    const root = mkdtempSync(join(tmpdir(), 'cr-tree-'));
    try {
      const L = { ...layout(root), makeRandDir: (p: string) => { const d = join(root, `X-${p}`); mkdirSync(d, { recursive: true }); return d; } };
      mkdirSync(join(root, 'T', 's0', '001', 'stale'), { recursive: true });
      writeFileSync(join(root, 'T', 's0', '001', 'left.txt'), 'an earlier run left me');
      const tree = new Map<string, TreeEntry>();
      applyTreeDelta(tree, {
        tree: {
          '<tmp>/001': { t: 'd', m: 0o755 },
          '<tmp>/001/AGENTS.md': { t: 'f', m: 0o600, c: '.repo/<lt>repo>/ <lt>lt> at <tmp>/001\n' },
          '<tmp>/001/bin': { t: 'f', m: 0o755, b64: '/wAB' },
          '<tmp>/001/cur': { t: 'l', to: 'bin' },
          '/tmp/pfp-<n>/h.sock': { t: 's' },
          '/tmp/tmux-<n>/default': { t: 's' },
        },
      });
      syncTree(tree, L);
      const d = join(root, 'T', 's0', '001');
      assert.equal(readFileSync(join(d, 'AGENTS.md'), 'utf8'), `.repo/<repo>/ <lt> at ${d}\n`);
      assert.equal(statSync(join(d, 'AGENTS.md')).mode & 0o777, 0o600);
      assert.deepEqual([...readFileSync(join(d, 'bin'))], [0xff, 0x00, 0x01]);
      assert.equal(readlinkSync(join(d, 'cur')), 'bin');
      assert.ok(!existsSync(join(d, 'left.txt')) && !existsSync(join(d, 'stale')));
      assert.deepEqual(treeSockets(tree), ['/tmp/pfp-<n>/h.sock']);
      applyTreeDelta(tree, { tree: { '<tmp>/001/cur': { t: 'l', to: 'AGENTS.md' } }, tree_gone: ['<tmp>/001/bin'] });
      syncTree(tree, L);
      assert.equal(readlinkSync(join(d, 'cur')), 'AGENTS.md');
      assert.ok(!existsSync(join(d, 'bin')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('record (record.ts): the recording re-recorded from the pf under test', () => {
  const pf = `'${process.execPath}' '${join(HERE, 'fixtures', 'fake-pf.ts')}'`;
  const opt = { pf, repo: '/nonexistent-repo', hostPath: process.env.PATH ?? '', runTimeoutMs: 20_000 };
  const replay = (text: string) => replayTest(parseGolden('TestTree', 'mem', text), opt);
  const events = (text: string) => text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

  test('a recording the pf passes is kept byte for byte', T, async () => {
    const text = treeGolden();
    const o = await recordTest('TestTree', text, new Set(), opt);
    assert.deepEqual([o.text, o.changed, o.errors], [text, [], []]);
  });

  test('what the pf does otherwise is recorded — output, writes, an unrecorded request — and then replays green', T, async () => {
    const broken = treeGolden((l) => {
      (l[1] as { stdout: string }).stdout = 'not what it prints\n';
      (l[1] as { tree_after: object }).tree_after = { '<tmp>/001/ws/out.txt': { t: 'f', m: 420, c: 'y' }, '<tmp>/001/ws/gone.txt': { t: 'f', m: 420, c: 'z' } };
      l.splice(2, 1); // run 2's GET /profiles
    });
    assert.equal((await replay(broken)).status, 'fail');
    const o = await recordTest('TestTree', broken, new Set(), opt);
    assert.deepEqual([o.changed, o.requestsAdded, o.errors], [[1, 2], 1, []]);
    const r = await replay(o.text as string);
    assert.equal(r.status, 'pass', r.runs.flatMap((x) => x.problems).join('\n'));
    const [, run1, req2, run2] = events(o.text as string);
    assert.deepEqual(run1?.tree_after, { '<tmp>/001/ws/out.txt': { t: 'f', m: 420, c: 'x' } });
    assert.deepEqual([req2?.kind, req2?.method, req2?.path, req2?.status, req2?.socket, req2?.run], ['daemon', 'GET', '/profiles', 599, '/tmp/pfp-<n>/h.sock', 2]);
    assert.match(run2?.stdout as string, /^profiles 599 \{"code":"REPLAY-UNRECORDED"/m);
    // a second pass over its own recording changes nothing
    assert.equal((await recordTest('TestTree', o.text as string, new Set(), opt)).text, o.text);
  });

  test('a dropped run goes with its requests; its tree changes fold into the next run, which replays as before', T, async () => {
    const o = await recordTest('TestTree', treeGolden(), new Set([1]), opt);
    assert.deepEqual([o.dropped, o.changed], [[1], []]);
    const evs = events(o.text as string);
    assert.deepEqual(evs.map((e) => [e.kind, e.run]), [['daemon', 2], ['run', 2]]);
    const tree = evs[1]?.tree as Record<string, unknown>;
    assert.deepEqual(tree['<tmp>/001/ws/lanes/a/LANE.md'], { t: 'f', m: 420, c: laneText('x') });
    assert.ok(!('<tmp>/001/ws/cur' in tree) && !('<tmp>/001/ws/out.txt' in tree));
    assert.deepEqual(evs[1]?.tree_gone, ['<tmp>/001/ws/cur', '<tmp>/001/ws/out.txt']);
    assert.equal((await replay(o.text as string)).status, 'pass');
    assert.equal((await recordTest('TestTree', treeGolden(), new Set([1, 2]), opt)).text, null);
  });
  test('provenance goes per test: a rewritten recording gets its meta, a deleted one loses it, MANIFEST.json stays', { timeout: 120_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'cr-meta-'));
    try {
      const manifest = '{\n  "recording": "fixed"\n}\n';
      writeFileSync(join(dir, 'MANIFEST.json'), manifest);
      writeFileSync(join(dir, 'TestKept.jsonl'), treeGolden());
      writeFileSync(join(dir, 'TestChanged.jsonl'), treeGolden((l) => { (l[1] as { stdout: string }).stdout = 'not what it prints\n'; }));
      writeFileSync(join(dir, 'TestGone.jsonl'), treeGolden());
      writeFileSync(join(dir, 'TestGone.meta.json'), '{}\n');
      writeFileSync(join(dir, 'drop.txt'), 'TestGone#1\nTestGone#2\n');
      const r = spawnSync(process.execPath, [join(HERE, 'record.ts'), '--pf', pf, '--golden', dir, '--drop', join(dir, 'drop.txt'), '--label', 'fake pf'], { encoding: 'utf8', timeout: 100_000 });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(readFileSync(join(dir, 'MANIFEST.json'), 'utf8'), manifest);
      const meta = JSON.parse(readFileSync(join(dir, 'TestChanged.meta.json'), 'utf8')) as Record<string, string>;
      assert.deepEqual(Object.keys(meta), ['commit', 'describe', 'pf_under_test', 'command', 'recorded_at']);
      assert.equal(meta.pf_under_test, 'fake pf');
      assert.ok(!existsSync(join(dir, 'TestKept.meta.json')), 'a recording kept byte for byte gets no meta');
      assert.ok(!existsSync(join(dir, 'TestGone.jsonl')) && !existsSync(join(dir, 'TestGone.meta.json')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The meta is committed; a machine's directories in it leak and differ per lane.
  test('the meta names no absolute path: not the pf built under a temp dir, its HOME, nor the tree', { timeout: 120_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'cr-meta-abs-'));
    try {
      const build = join(dir, 'build');
      mkdirSync(build);
      writeFileSync(join(build, 'fake-pf.ts'), readFileSync(join(HERE, 'fixtures', 'fake-pf.ts')));
      const golden = join(dir, 'golden');
      mkdirSync(golden);
      const builtPf = `'${process.execPath}' '${join(build, 'fake-pf.ts')}'`;
      const record = (name: string, extra: string[]) => {
        writeFileSync(join(golden, `${name}.jsonl`), treeGolden((l) => { (l[1] as { stdout: string }).stdout = 'not what it prints\n'; }));
        const r = spawnSync(process.execPath, [join(HERE, 'record.ts'), '--pf', builtPf, '--golden', golden, '--only', name, ...extra], { encoding: 'utf8', timeout: 100_000 });
        assert.equal(r.status, 0, r.stdout + r.stderr);
        return readFileSync(join(golden, `${name}.meta.json`), 'utf8');
      };
      const metas = [
        record('TestNoLabel', []),
        record('TestPathLabel', ['--label', `pf from ${build} under ${homedir()}`, '--match', `${dir}|Test`]),
      ];
      for (const text of metas) {
        for (const p of [dir, tmpdir(), homedir(), REPO_ROOT, process.execPath]) assert.ok(!text.includes(p), `meta names ${p}:\n${text}`);
        assert.doesNotMatch(text, /(^|[\s'"=:,(])\/[^\s'"]/m, `meta holds an absolute path:\n${text}`);
      }
      assert.equal((JSON.parse(metas[0] as string) as Record<string, string>).pf_under_test, "this tree's pf");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('no committed meta names an absolute path', T, () => {
    const files = readdirSync(GOLDEN_DIR).filter((f) => f.endsWith('.meta.json'));
    assert.ok(files.length > 0);
    for (const f of files) assert.doesNotMatch(readFileSync(join(GOLDEN_DIR, f), 'utf8'), /(^|[\s'"=:,(])\/[^\s'"]/m, f);
  });
});
