import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cannedWI, fakeStation, noIndex, runPf, scratch, writeDevelopLane, writeSimpleLane } from '../helpers.ts';

const hint = 'file create: bundle steps: develop = build -> review -> sync -> verification -> publish -> merge; every acceptance criterion must name the step that carries it, written as <criterion> — carried by <step id>\n';
const cannedDetail = '\npf-42 (wi_abc)\n  status:   ready (priority normal)\n  project:  polyforge\n  goal:     the goal\n  labels:   a\n  bundle:   -\n  created:  2026-10-01T00:00:00Z\n';

test('file create enriches exclusive-bundle conflicts with the lowest-seq open ticket and falls back cleanly', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const conflict = '{"code":"CORE-409","detail":"polyforge#8 (draft) of project polyforge is still open on bundle integrate: one at a time","extra":{"reason":"OPEN_ON_BUNDLE"}}';
  let listAnswer = { status: 200, body: '{"items":[]}' };
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/work-items': { status: 409, body: conflict },
    'GET /aihub/api/v1/work-items?bundle=integrate&limit=200&project=polyforge': () => listAnswer,
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const base5 = 'file create: polyforge#5 of polyforge is draft on the lane integrate, which declares exclusive: true — one unfinished work item at a time, nothing was filed';
  const base8 = 'file create: polyforge#8 of polyforge is ready on the lane integrate, which declares exclusive: true — one unfinished work item at a time, nothing was filed';
  const cases: Array<[string, number, string, string[], string]> = [
    ['unclaimed draft suggests submit or cancel', 200, JSON.stringify({ items: [
      { id: 'wi_d', slug: 'polyforge#2', seq: 2, status: 'done', created_at: '2026-11-01T00:00:00Z' },
      { id: 'wi_o', slug: 'polyforge#8', seq: 8, status: 'draft', created_at: '2026-11-12T08:00:00Z' },
      { id: 'wi_e', slug: 'polyforge#5', seq: 5, status: 'draft', created_at: '2026-11-01T08:00:00Z' },
    ] }), [], `pf: CORE-409: ${base5}; it was filed at 2026-11-01T08:00:00Z and no machine has claimed it: unless its filer is submitting it right now, run it with \`pf submit polyforge#5\` or drop it with \`pf cancel polyforge#5\`\n`],
    ['same timestamp chooses lower seq even when listed after higher seq', 200, JSON.stringify({ items: [
      { id: 'wi_hi', slug: 'polyforge#9', seq: 9, status: 'parked', assignee: 'u_1', created_at: '2026-11-12T08:00:00Z' },
      { id: 'wi_lo', slug: 'polyforge#8', seq: 8, status: 'ready', created_at: '2026-11-12T08:00:00Z' },
    ] }), [], `pf: CORE-409: ${base8}; it was filed at 2026-11-12T08:00:00Z and no machine has claimed it: unless its filer is submitting it right now, run it with \`pf submit polyforge#8\` or drop it with \`pf cancel polyforge#8\`\n`],
    ['claimed or running omits submit hint', 200, JSON.stringify({ items: [
      { id: 'wi_r', slug: 'polyforge#8', seq: 8, status: 'running', assignee: 'u_1', created_at: '2026-11-12T08:00:00Z' },
    ] }), [], 'pf: CORE-409: file create: polyforge#8 of polyforge is running on the lane integrate, which declares exclusive: true — one unfinished work item at a time, nothing was filed\n'],
    ['list failure falls back to hub detail', 500, '{"code":"CORE-500","detail":"down"}', [], 'pf: CORE-409: polyforge#8 (draft) of project polyforge is still open on bundle integrate: one at a time\n'],
    ['only terminal items falls back to hub detail', 200, JSON.stringify({ items: [{ id: 'wi_d', slug: 'polyforge#5', seq: 5, status: 'done' }] }), [], 'pf: CORE-409: polyforge#8 (draft) of project polyforge is still open on bundle integrate: one at a time\n'],
    ['json mode emits enriched error envelope', 200, JSON.stringify({ items: [{ id: 'wi_r', slug: 'polyforge#8', seq: 8, status: 'running' }] }), ['--json'], JSON.stringify({ code: 'CORE-409', detail: 'file create: polyforge#8 of polyforge is running on the lane integrate, which declares exclusive: true — one unfinished work item at a time, nothing was filed', extra: { reason: 'OPEN_ON_BUNDLE' } }) + '\n'],
  ];
  for (const [label, status, body, prefix, stderr] of cases) {
    listAnswer = { status, body };
    const r = await runPf([...prefix, 'file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'integrate'], env);
    assert.deepEqual(r, { code: 1, stdout: '', stderr }, label);
  }
});

test('file create carrier hint follows lane acceptance, stays silent without a requiring lane, and fails closed when daemon is down', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const lanes = writeDevelopLane(join(sc.dir, 'lanes'));
  writeSimpleLane(lanes, 'plain');
  writeSimpleLane(lanes, 'nolist', 'none');
  const status = { status: 200, body: JSON.stringify({ machine_id: 'm-1', workflows_dir: lanes, custom_workflows_dir: join(sc.dir, 'custom'), jobs: [], queue: {} }) };
  const st = await fakeStation({ 'GET /profiles': noIndex, 'GET /status': status, 'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI } });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const plainHint = 'file create: bundle steps: plain = work; every acceptance criterion must name the step that carries it, written as <criterion> — carried by <step id>\n';
  for (const [args, stderr, json] of [
    [['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'develop', '--content', '## Acceptance\n- x\n'], hint, false],
    [['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'develop', '--content', 'unit tests carried by build'], hint, false],
    [['--json', 'file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'develop'], hint, true],
    [['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'plain'], plainHint, false],
    [['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'nolist', '--content', 'plain'], '', false],
    [['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'no-such-lane'], '', false],
    [['file', 'create', '--project', 'polyforge', '--goal', 'g'], '', false],
  ] as Array<[string[], string, boolean]>) {
    const r = await runPf(args, env);
    assert.deepEqual(r, { code: 0, stdout: json ? cannedWI + '\n' : cannedDetail, stderr }, args.join(' '));
  }
  const down = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'develop'], { ...sc.env, PF_DAEMON_SOCKET: join(sc.dir, 'absent.sock') });
  assert.equal(down.code, 1);
  assert.equal(down.stdout, '');
  assert.match(down.stderr, /^pf: DAEMON-410: the Host's effective workspace index could not be read \(GET \/profiles: .*so this command's Cell is unknown and nothing was sent/);
});

test('file create infers a single mapped project from cwd, routes across Cells, and refuses multi-project, outside, or nested workspaces', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const lanes = writeDevelopLane(join(sc.dir, 'lanes'));
  const sub = join(sc.ws, 'sub');
  const wsAlpha = join(sc.dir, 'ws-alpha');
  const outside = join(sc.dir, 'outside');
  for (const d of [sub, wsAlpha, outside]) mkdirSync(d, { recursive: true });
  let profilesBody = '{"profiles":[],"index":[]}';
  const st = await fakeStation({
    'GET /profiles': () => ({ status: 200, body: profilesBody }),
    'GET /status': { status: 200, body: JSON.stringify({ machine_id: 'm-1', workflows_dir: lanes, custom_workflows_dir: join(sc.dir, 'custom'), jobs: [], queue: {} }) },
    'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI },
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const cfgPath = join(sc.dir, 'xdg', 'polyforge', 'config.toml');
  const reqErr = 'pf: file create: --project is required — there is no default project (polyforge#113); workspaces and their projects are declared in [workspace."<path>"] sections of config.toml (`pf doctor` checks the mapping)\n';
  for (const cwd of [sc.ws, sub]) {
    st.seen.length = 0;
    const ok = await runPf(['file', 'create', '--goal', 'inferred'], env, { cwd });
    assert.deepEqual(ok, { code: 0, stdout: cannedDetail, stderr: '' });
    assert.equal(st.seen.find((s) => s.method === 'POST')!.body, '{"project":"polyforge","goal":"inferred"}');
  }
  assert.deepEqual(await runPf(['file', 'create', '--goal', 'out'], env, { cwd: outside }), { code: 1, stdout: '', stderr: reqErr });
  await sc.file.update({ hub: 'alpha' }, { server: 'http://alpha.invalid:1' }, sc.file.read({ hub: 'alpha' }));
  await sc.file.update({ workspace: wsAlpha }, { name: 'ws-alpha', project: { aproj: { hub: 'alpha' } } }, sc.file.read({ workspace: wsAlpha }));
  profilesBody = JSON.stringify({ profiles: [], index: [
    { profile: 'default', workspace: sc.ws, projects: ['polyforge'] },
    { profile: 'alpha', workspace: wsAlpha, projects: ['aproj'] },
  ] });
  st.seen.length = 0;
  assert.deepEqual(await runPf(['--profile', 'alpha', 'file', 'create', '--goal', 'no project'], env, { cwd: outside }), { code: 1, stdout: '', stderr: reqErr });
  assert.equal(st.seen.length, 0);
  const routedAdv = await runPf(['--profile', 'alpha', 'file', 'create', '--project', 'aproj', '--goal', 'routed advisory', '--bundle', 'develop', '--content', '## Acceptance\n- pass\n'], env, { cwd: outside });
  assert.deepEqual(routedAdv, { code: 0, stdout: cannedDetail, stderr: hint });
  assert.equal(st.seen.some((s) => s.path === '/profiles'), false);
  const advPost = st.seen.find((s) => s.method === 'POST')!;
  assert.equal(advPost.headers['x-pf-profile'], 'alpha');
  assert.equal(advPost.body, '{"project":"aproj","goal":"routed advisory","content":"## Acceptance\\n- pass\\n","bundle_name":"develop"}');
  st.seen.length = 0;
  const routedInfer = await runPf(['file', 'create', '--goal', 'routed inferred'], env, { cwd: wsAlpha });
  assert.deepEqual(routedInfer, { code: 0, stdout: cannedDetail, stderr: '' });
  const inferPost = st.seen.find((s) => s.method === 'POST')!;
  assert.equal(inferPost.headers['x-pf-profile'], 'alpha');
  assert.equal(inferPost.body, '{"project":"aproj","goal":"routed inferred"}');
  const wsKey = { workspace: sc.ws };
  await sc.file.update(wsKey, { name: 'ws', project: { polyforge: { hub: 'default' }, second: { hub: 'default' } } }, sc.file.read(wsKey));
  profilesBody = '{"profiles":[],"index":[]}';
  const multi = await runPf(['file', 'create', '--goal', 'no pick'], env, { cwd: sc.ws });
  assert.deepEqual(multi, { code: 1, stdout: '', stderr: `pf: file create: --project is required — workspace ${sc.ws} maps 2 projects (polyforge, second); pass --project explicitly (no default is invented)\n` });
  st.seen.length = 0;
  const explicit = await runPf(['file', 'create', '--project', 'second', '--goal', 'explicit'], env, { cwd: sc.ws });
  assert.deepEqual(explicit, { code: 0, stdout: cannedDetail, stderr: '' });
  assert.equal(st.seen.find((s) => s.method === 'POST')!.body, '{"project":"second","goal":"explicit"}');
  writeFileSync(cfgPath, `[hub.default]\nserver = "http://x.invalid:1"\n[workspace."${sc.ws}"]\nname = "ws"\n[workspace."${sc.ws}".project.a]\nhub = "default"\n[workspace."${sub}"]\nname = "sub"\n[workspace."${sub}".project.b]\nhub = "default"\n`);
  assert.deepEqual(await runPf(['file', 'create', '--goal', 'nested'], env, { cwd: sub }), {
    code: 1,
    stdout: '',
    stderr: `pf: Invalid config.toml: nested workspace ${sub} in ${cfgPath}\n`,
  });
});

test('file create --attr nests sibling dot paths and rejects duplicate, overlapping, and empty-segment paths', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const st = await fakeStation({ 'GET /profiles': noIndex, 'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI } });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const ok = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'nest', '--attr', 'split.origin=wi_O', '--attr', 'split.unit=bg-ui', '--attr', 'team=x', '--attr', 'num=3'], env);
  assert.deepEqual(ok, { code: 0, stdout: cannedDetail, stderr: '' });
  assert.deepEqual(JSON.parse(st.seen.find((s) => s.method === 'POST')!.body), { project: 'polyforge', goal: 'nest', attrs: { num: 3, split: { origin: 'wi_O', unit: 'bg-ui' }, team: 'x' } });
  const bad: Array<[string[], string]> = [
    [['a.b=1', 'a.b=1'], 'pf: --attr a.b: the path "a.b" is assigned twice\n'],
    [['a.b=1', 'a.b=2'], 'pf: --attr a.b: the path "a.b" is assigned twice\n'],
    [['a=1', 'a.b=2'], 'pf: --attr a: the path "a" is assigned beside its sub-path "a.b" — a parent and its sub-path cannot both be assigned\n'],
    [['a.b=2', 'a=1'], 'pf: --attr a.b: the path "a.b" is assigned beside its sub-path "a" — a parent and its sub-path cannot both be assigned\n'],
    [['a.b.c=1', 'a.b=2'], 'pf: --attr a.b.c: the path "a.b.c" is assigned beside its sub-path "a.b" — a parent and its sub-path cannot both be assigned\n'],
    [['a={"b":"x"}', 'a.b=y'], 'pf: --attr a: the path "a" is assigned beside its sub-path "a.b" — a parent and its sub-path cannot both be assigned\n'],
    [['a={"b":"x"}', 'a.c=y'], 'pf: --attr a: the path "a" is assigned beside its sub-path "a.c" — a parent and its sub-path cannot both be assigned\n'],
    [['a.c=y', 'a={"b":"x"}'], 'pf: --attr a.c: the path "a.c" is assigned beside its sub-path "a" — a parent and its sub-path cannot both be assigned\n'],
    [['a={}', 'a.b=1'], 'pf: --attr a: the path "a" is assigned beside its sub-path "a.b" — a parent and its sub-path cannot both be assigned\n'],
    [['a..b=1'], 'pf: --attr a..b: "a..b" is not an attrs path (empty segment)\n'],
    [['.a=1'], 'pf: --attr .a: ".a" is not an attrs path (empty segment)\n'],
    [['a.=1'], 'pf: --attr a.: "a." is not an attrs path (empty segment)\n'],
  ];
  for (const [pairs, stderr] of bad) {
    st.seen.length = 0;
    const args = ['file', 'create', '--project', 'polyforge', '--goal', 'bad', ...pairs.flatMap((p) => ['--attr', p])];
    assert.deepEqual(await runPf(args, env), { code: 1, stdout: '', stderr }, pairs.join(', '));
    assert.equal(st.seen.some((s) => s.method === 'POST'), false);
  }
});
