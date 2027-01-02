import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryWriterLine } from '@polyforge/memory';
import { GoRawJSON } from '@polyforge/kernel';
import { fakeStation, runPf, type Answer, type Seen } from '../helpers.ts';

const T = { timeout: 15_000 };

async function inStep(handler: (verb: string, args: Record<string, unknown>, req: Seen) => Answer, fn: (env: Record<string, string>, seen: Seen[]) => Promise<void>): Promise<void> {
  const st = await fakeStation((req) => {
    const call = JSON.parse(req.body || '{}') as { verb?: string; args?: Record<string, unknown> };
    return handler(call.verb ?? '', call.args ?? {}, req);
  });
  try {
    await fn({ PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'pfst_test', PF_DAEMON_SOCKET: st.socket }, st.seen);
  } finally {
    await st.close();
  }
}

test('pf step ask is no subcommand: a step asks no one, and nothing reaches the station', T, async () => {
  await inStep(() => ({ body: '{}' }), async (env, seen) => {
    assert.deepEqual(await runPf(['step', 'ask', 'which way?'], env), { code: 1, stdout: '', stderr: 'pf: step: unknown subcommand "ask" (see `pf help step`)\n' });
    assert.equal(seen.length, 0);
  });
});

test('pf step memory show: the human header (writer details, the byte cap) and --json (the server bytes plus "content")', T, async () => {
  const meta = '{"id":"mem_1","type":"experience.wrap","title":"","owner_user_id":"u_1","writer_kind":"step","writer_details":{"wi":"wi_1","n":3,"skip":"","none":null,"o":{"a": 1}},"visibility":"project","updated_at":"t","content_len":9}';
  await inStep(() => ({ body: `{"meta":${meta} ,"content":"the body\\n<&>"}` }), async (env, seen) => {
    const human = await runPf(['step', 'memory', 'show', 'mem_1', '--max-bytes', '5'], env);
    assert.deepEqual(human, {
      code: 0,
      stderr: '',
      stdout: 'id: mem_1\ntype: experience.wrap\ntitle: -\nauthor: u_1\nwriter: step (n=3, o={"a":1}, wi=wi_1)\nvisibility: project\nupdated: t\ncontent_len: 9\n\nthe b\n[truncated: showed 5 of 12 bytes — use --max-bytes 0 for the full body]\n',
    });
    assert.equal(seen[0]!.body, '{"verb":"memory.show","args":{"id":"mem_1"}}');
    const json = await runPf(['--json', 'step', 'memory', 'show', 'mem_1'], env);
    assert.deepEqual(json, { code: 0, stderr: '', stdout: JSON.stringify(JSON.parse(meta)).slice(0, -1) + ',"content":"the body\\n<&>"}\n' });
  });
  await inStep(() => ({ body: '{"content":"x"}' }), async (env) => {
    assert.deepEqual(await runPf(['step', 'memory', 'show', 'mem_1'], env), { code: 1, stdout: '', stderr: "pf: step memory show: the daemon's answer is unreadable\n" });
  });
  assert.equal(memoryWriterLine(null, undefined), '-');
  assert.equal(memoryWriterLine('human', undefined), 'human');
  assert.equal(memoryWriterLine('human', new GoRawJSON('{"a":"","b":null}')), 'human');
});

test('pf step remember: tags trimmed (none = null), the body from @file, the local check before any call', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c6-rem-'));
  try {
    writeFileSync(join(dir, 'b.md'), '做了什么\n');
    await inStep(() => ({ body: '{"id":"mem_9","type":"experience.wrap","visibility":"project"}' }), async (env, seen) => {
      assert.deepEqual(await runPf(['step', 'remember', '--type', 'experience.wrap', '--title', ' t ', '@b.md'], env, { cwd: dir }), { code: 0, stdout: 'stored mem_9 (type experience.wrap, visibility project)\n', stderr: '' });
      assert.equal(seen[0]!.body, '{"verb":"remember","args":{"type":"experience.wrap","title":"t","tags":null,"content":"做了什么\\n"}}');
      await runPf(['step', 'remember', '--type', 'experience.wrap', '--title', 't', '--tags', ' a, ,b ', 'x', 'y'], env);
      assert.equal(seen[1]!.body, '{"verb":"remember","args":{"type":"experience.wrap","title":"t","tags":["a","b"],"content":"x y"}}');
      assert.deepEqual(await runPf(['step', 'remember', '--type', 'experience.wrap', '--title', 't', '@missing.md'], env, { cwd: dir }), { code: 1, stdout: '', stderr: 'pf: step remember: open missing.md: no such file or directory\n' });
      assert.deepEqual(await runPf(['step', 'remember', '--type', 'experience.wrap', '--title', 't'], env), { code: 1, stdout: '', stderr: 'pf: step remember: refused — the body is empty\n' });
      assert.equal(seen.length, 2);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pf step hub: JSON values go out as values; batch null is [], a non-array is refused', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c6-hub-'));
  try {
    writeFileSync(join(dir, 'null.json'), 'null\n');
    writeFileSync(join(dir, 'obj.json'), '{"verb":"file"}');
    writeFileSync(join(dir, 'ops.json'), '[ {"verb" : "attrs", "value": {"x": "<b>"}} ]');
    await inStep(() => ({ body: '{"call":4,"pending":["4.1"],"note":"recorded pending"}' }), async (env, seen) => {
      const r = await runPf(['step', 'hub', 'attrs', 'wi_x', '--set', 'integration', '{ "state" : "<a&b>" }', '--if', 'p=a=b', '--if', 'p=c'], env);
      assert.deepEqual(r, { code: 0, stdout: '4.1: recorded pending\n', stderr: '' });
      assert.equal(seen[0]!.body, '{"verb":"hub.attrs","args":{"target":"wi_x","name":"integration","value":{"state":"<a&b>"},"if":{"p":"c"},"per_owner":""}}');
      await runPf(['step', 'hub', 'batch', '@null.json'], env, { cwd: dir });
      assert.equal(seen[1]!.body, '{"verb":"hub.batch","args":{"ops":[]}}');
      await runPf(['step', 'hub', 'batch', '@ops.json'], env, { cwd: dir });
      assert.equal(seen[2]!.body, '{"verb":"hub.batch","args":{"ops":[{"verb":"attrs","value":{"x":"<b>"}}]}}');
      assert.deepEqual(await runPf(['step', 'hub', 'batch', '@obj.json'], env, { cwd: dir }), {
        code: 1, stdout: '',
        stderr: 'pf: step hub batch: the ops file is a JSON array of writes ({"verb": "file"|"attrs"|"wrap-attrs", …}): expected an array, got an object\n',
      });
      assert.deepEqual(await runPf(['step', 'hub', 'list'], env), { code: 0, stdout: '{"call":4,"pending":["4.1"],"note":"recorded pending"}\n', stderr: '' });
      assert.equal(seen[3]!.body, '{"verb":"hub.list","args":{"status":"","bundle":"","attrs":null,"limit":0}}');
      assert.deepEqual(await runPf(['step', 'hub', 'wrap-attrs', 'landing', ''], env), { code: 1, stdout: '', stderr: 'pf: step hub wrap-attrs is required (JSON, @file or -)\n' });
      assert.equal(seen.length, 4);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('step context: the token is the Bearer and no Cell is resolved or named; without both markers nothing is sent; --profile is refused', T, async () => {
  await inStep(() => ({ body: '{"work_item":"wi_1","known":true,"events":[],"last_seq":0}' }), async (env, seen) => {
    const tok = { ...env, PF_STEP_TOKEN: 'pfst_x' };
    const r = await runPf(['step', 'note', 'list'], tok);
    assert.equal(r.code, 0, r.stderr);
    assert.equal((await runPf(['--json', 'watch', 'wi_1', '--once'], tok)).code, 0);
    assert.deepEqual(seen.map((s) => [s.method, s.path, s.headers.authorization, s.headers['x-pf-profile']]), [
      ['POST', '/step/call', 'Bearer pfst_x', undefined],
      ['GET', '/jobs/wi_1/watch?after=0', 'Bearer pfst_x', undefined],
    ]);
    const n = seen.length;
    const outside = 'pf: step: runs inside a workflow step only (PF_WI_ID and PF_DAEMON_ID are not set): it is a step\'s entry point into the daemon that started it\n';
    assert.deepEqual(await runPf(['step', 'recall', 'q'], { PF_DAEMON_SOCKET: env.PF_DAEMON_SOCKET!, PF_STEP_TOKEN: 'pfst_x' }), { code: 1, stdout: '', stderr: outside });
    assert.deepEqual(await runPf(['step', 'recall', 'q'], { PF_DAEMON_SOCKET: env.PF_DAEMON_SOCKET!, PF_WI_ID: 'wi_st', PF_STEP_TOKEN: 'pfst_x' }), { code: 1, stdout: '', stderr: outside });
    const prof = await runPf(['--profile', 'alpha', 'step', 'recall', 'q'], tok);
    assert.equal(prof.code, 1);
    assert.match(prof.stderr, /^pf: DAEMON-403: --profile alpha refused inside a workflow step or task/);
    assert.equal(seen.length, n);
  });
});

test('step plan --base outside a step plans the checkout in the current directory', T, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'c6-plan-')));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: dir, stdio: 'ignore' });
  try {
    git('init', '-q');
    for (const file of ['one', 'two']) {
      writeFileSync(join(dir, file), file);
      git('add', '-A');
      git('commit', '-qm', file);
    }
    mkdirSync(join(dir, '.polyforge'));
    writeFileSync(join(dir, '.polyforge/verify-scope.conf'), 'stack=npm\nfast_gate=touch ran\nscoped_command=one|touch ran one\nscoped_command=two|touch ran two\nfull_command=touch ran all\n');
    await inStep(() => ({ body: '{}' }), async (step, seen) => {
      const env = { PF_DAEMON_SOCKET: step.PF_DAEMON_SOCKET! };
      const planned = async (args: string[], cwd = dir) => {
        const r = await runPf(['step', 'plan', ...args], env, { cwd });
        assert.equal(r.code, 0, r.stderr);
        return (JSON.parse(r.stdout) as { commands: { cwd: string; argv: string[] }[] }).commands.map(c => [c.cwd, ...c.argv]);
      };
      const light = [[dir, 'sh', '-c', 'touch ran'], [dir, 'sh', '-c', 'touch ran two']];
      assert.deepEqual(await planned(['--base', 'HEAD~1']), light);
      assert.deepEqual(await planned(['--base=HEAD~1']), light);
      assert.deepEqual(await planned(['--base', 'HEAD~1'], join(dir, '.polyforge')), light, 'from a subdirectory');
      assert.deepEqual(await planned(['--base', 'HEAD~1', '--tier', 'full']), [[dir, 'sh', '-c', 'touch ran'], [dir, 'sh', '-c', 'touch ran all']]);
      const bare = await runPf(['step', 'plan'], env, { cwd: dir });
      assert.equal(bare.code, 1);
      assert.match(bare.stderr, /^pf: step: runs inside a workflow step only/);
      const inside = await runPf(['step', 'plan', '--base', 'HEAD~1'], step, { cwd: dir });
      assert.equal(inside.code, 1);
      assert.match(inside.stderr, /--base/);
      assert.equal(existsSync(join(dir, 'ran')), false);
      assert.equal(seen.length, 0);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pf step note: the note, its list and the wrap mark go to the station as note.*; the evidence lines join; no work item or time is sent', T, async () => {
  const note = '{"id":"win_1","work_item_id":"wi_st","slug":"p#1","kind":"decision","title":"chose A","body":"","evidence":"","step":"build","round":1,"spawn":1,"machine_id":"m","noted_at":"t","created_at":"t","state":"open"}';
  await inStep((verb) => ({ body: verb === 'note.list' ? `{"notes":[${note}],"tickets":[]}` : note }), async (env, seen) => {
    let r = await runPf(['step', 'note', '--kind', '自行决定', '--title', 'chose A', '--evidence', 'npm test → 0', '--evidence', 'a.ts:3', 'it', 'is', 'cheaper'], env);
    assert.deepEqual(r, { code: 0, stdout: 'noted win_1 (decision) — go on with your work\n', stderr: '' });
    assert.deepEqual(JSON.parse(seen[0]!.body), { args: { body: 'it is cheaper', evidence: 'npm test → 0\na.ts:3', kind: '自行决定', title: 'chose A' }, verb: 'note.add' });
    r = await runPf(['step', 'note', 'list'], env);
    assert.deepEqual(r, { code: 0, stdout: 'win_1  decision  open  chose A\n', stderr: '' });
    assert.deepEqual(JSON.parse(seen[1]!.body), { args: {}, verb: 'note.list' });
    r = await runPf(['step', 'note', 'mark', 'win_1', '--as', 'follow-up', '--reason', 'later'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(seen[2]!.body), { args: { id: 'win_1', reason: 'later', state: 'follow-up' }, verb: 'note.mark' });
    assert.equal((await runPf(['step', 'note', '--title', 'x'], env)).code, 1, 'no --kind');
    assert.equal((await runPf(['step', 'note', 'mark'], env)).code, 1, 'no id');
    assert.equal(seen.length, 3);
  });
});

test('pf step followup: the report and the project list go to the station as followup.*; an encode-check work item is said', T, async () => {
  const item = '{"id":"fu_1","project":"p","fp":"x","title":"retry budget","severity":"unrated","state":"unclaimed","occurrences":2,"sources":[],"created_by":"u","created_at":"t","updated_at":"t"}';
  await inStep((verb) => ({ body: verb === 'followup.list' ? `{"followups":[${item}],"total":1}` : `{"followup":${item},"created":false,"linked":true,"encode_check":"p#9"}` }), async (env, seen) => {
    let r = await runPf(['step', 'followup', '--title', 'retry budget', '--area', 'core', '--note', 'win_1', 'seen', 'twice'], env);
    assert.deepEqual(r, { code: 0, stdout: 'already in the ledger, now seen again: fu_1 (seen 2)\nseen more than once: p#9 was filed to encode it as a check\n', stderr: '' });
    assert.deepEqual(JSON.parse(seen[0]!.body), { args: { area: 'core', body: 'seen twice', note: 'win_1', recurs: '', severity: '', title: 'retry budget' }, verb: 'followup.add' });
    r = await runPf(['step', 'followup', 'list', '--mine'], env);
    assert.deepEqual(r, { code: 0, stdout: 'fu_1  unclaimed  seen 2  retry budget\n', stderr: '' });
    assert.deepEqual(JSON.parse(seen[1]!.body), { args: { area: '', mine: true, state: 'all' }, verb: 'followup.list' });
    assert.equal((await runPf(['step', 'followup', 'x'], env)).code, 1, 'no --title');
  });
});

test('step recall and step remember enforce search-only queries, policy rules, and step actor boundaries', T, async () => {
  const hit = { items: [{ id: 'mem_1', type: 'experience.debug', title: 'sqlite busy' }], total: 1 };
  let reply: Answer = { body: JSON.stringify(hit) };
  await inStep(() => reply, async (env, seen) => {
    assert.deepEqual(await runPf(['step', 'recall', '--any', '--type', 'experience.*', 'sqlite', 'busy'], env), {
      code: 0,
      stderr: '',
      stdout: '1 hit(s)\nID     TYPE              AUTHOR  WRITER  SUMMARY      UPDATED  TAGS\n-----  ----------------  ------  ------  -----------  -------  ----\nmem_1  experience.debug  -       -       sqlite busy           -\n',
    });
    assert.deepEqual(JSON.parse(seen[0]!.body), { verb: 'recall', args: { q: 'sqlite busy', type: 'experience.*', limit: 20, match: 'any' } });

    const before = seen.length;
    for (const [argv, stderr] of [
      [['step', 'recall'], 'pf: step recall: a query is required (a step searches only)\n'],
      [['step', 'recall', '--limit', '0', 'x'], 'pf: step recall: --limit must be 1..200\n'],
      [['step', 'recall', '--limit', '201', 'x'], 'pf: step recall: --limit must be 1..200\n'],
      [['step', 'remember', '--type', 'experience.debug', '--title', 't', 'b'], 'pf: step remember: refused — a workflow step writes only its experience.wrap summary (got type "experience.debug")\n'],
      [['step', 'remember', '--type', 'experience.wrap', 'b'], 'pf: step remember: refused — a title is required\n'],
      [['step', 'remember', '--type', 'experience.wrap', '--title', 't', 'token ghp_abcdefghijklmnopqrstuvwxyz0123'], 'pf: step remember: refused — the memory looks like it carries a credential value — name where the secret lives, never the value\n'],
    ] as const) {
      assert.deepEqual(await runPf([...argv], env), { code: 1, stdout: '', stderr });
    }
    for (const argv of [['doctor'], ['file', 'create', '--project', 'p', '--goal', 'g'], ['queue', '--project', 'p'], ['cancel', 'wi_x'], ['recall', '--project', 'p', 'x'], ['memory', 'show', 'm1'], ['remember', '--project', 'p', '--type', 'fact.note', 'x']]) {
      const r = await runPf(argv, env);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /^pf: DAEMON-403: pf \S+ refused inside a workflow step/);
    }
    assert.equal(seen.length, before);

    reply = { status: 409, body: '{"code":"DAEMON-409","detail":"already stored"}' };
    assert.deepEqual(await runPf(['step', 'remember', '--type', 'experience.wrap', '--title', 't', 'second'], env), {
      code: 1, stdout: '', stderr: 'pf: DAEMON-409: already stored\n',
    });
  });
});

test('step handoff, step plan, and step run validate arguments locally and forward tool calls', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-step-'));
  const report = join(dir, 'report.md');
  const log = join(dir, 'run.log');
  writeFileSync(report, '---\nverdict: merge\n---\nReady\n');
  let waiting = false;
  let handoffReply: Answer = { body: '{"status":"done","step":"build"}' };
  const st = await fakeStation((req) => {
    if (req.path === '/step/handoff') return handoffReply;
    if (req.path === '/step/plan') return { body: '{"commands":[]}' };
    if (req.path === '/step/run') {
      const body = JSON.parse(req.body) as { phase: string; exit?: number };
      if (body.phase === 'begin') return { body: JSON.stringify(waiting ? { waiting: 'exclusive gate' } : { id: '1', path: log, cwd: dir }) };
      return { body: JSON.stringify({ id: '1', exit: body.exit }) };
    }
    return { status: 404, body: '{}' };
  });
  const env = { PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'pfst_test', PF_DAEMON_SOCKET: st.socket };
  try {
    for (const [argv, stderr] of [
      [['step', 'handoff', '--body', `@${report}`], 'pf: Expected --status\n'],
      [['step', 'handoff', '--status', 'done'], 'pf: Expected --body\n'],
      [['step', 'handoff', '--status', 'done', 'extra'], 'pf: Unexpected handoff argument\n'],
      [['step', 'handoff', '--status', 'ask', '--body', 'inline'], 'pf: step handoff --body is @file (or - for stdin), not inline text\n'],
      [['step', 'handoff', '--status', 'fail', '--body', `@${join(dir, 'missing')}`], `pf: step handoff --body: open ${join(dir, 'missing')}: no such file or directory\n`],
      [['step', 'plan', 'extra'], 'pf: Unexpected plan argument\n'],
      [['step', 'run', 'true'], 'pf: Expected -- <command>\n'],
      [['step', 'run', '--heavy', '--'], 'pf: Expected -- <command>\n'],
      [['step', 'run', 'arg', '--', 'true'], 'pf: Unexpected step run argument\n'],
    ] as const) {
      assert.deepEqual(await runPf([...argv], env), { code: 1, stdout: '', stderr });
    }
    assert.equal(st.seen.length, 0);

    assert.deepEqual(await runPf(['step', 'handoff', '--status', 'done', '--body', `@${report}`], env), {
      code: 0, stdout: '{"status":"done","step":"build"}\n', stderr: '',
    });
    assert.deepEqual(JSON.parse(st.seen.at(-1)!.body), { status: 'done', body: '---\nverdict: merge\n---\nReady\n' });

    handoffReply = { status: 400, body: '{"code":"DAEMON-400","detail":"Invalid status or empty handoff"}' };
    assert.deepEqual(await runPf(['step', 'handoff', '--status', 'other', '--body', `@${report}`], env), {
      code: 1, stdout: '', stderr: 'pf: DAEMON-400: Invalid status or empty handoff\n',
    });

    assert.deepEqual(await runPf(['step', 'plan', '--check-carries', '--repo', 'app', '--tier', 'light'], env), {
      code: 0, stdout: '{"commands":[]}\n', stderr: '',
    });
    assert.deepEqual(JSON.parse(st.seen.at(-1)!.body), { tier: 'light', repo: 'app', checkCarries: true });

    const ran = await runPf(['step', 'run', '--heavy', '--label', 'unit', '--unit', 'parser', '--expect', 'fail', '--', 'sh', '-c', 'exit 3'], env);
    assert.deepEqual(ran, { code: 3, stdout: '{"id":"1","exit":3}\n', stderr: '' });
    const begin = JSON.parse(st.seen.at(-2)!.body) as Record<string, unknown>;
    assert.equal(begin.phase, 'begin');
    assert.equal(begin.heavy, true);
    assert.equal(begin.label, 'unit');
    assert.equal(begin.unit, 'parser');
    assert.equal(begin.expect, 'fail');

    waiting = true;
    assert.deepEqual(await runPf(['step', 'run', '--', 'true'], env), {
      code: 75, stdout: '{"waiting":"exclusive gate"}\n', stderr: 'pf step run: exclusive gate，原样再跑一次这条命令\n',
    });
  } finally {
    await st.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('step hub covers all six verbs and validation, and step subaction help stays offline', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-hub-'));
  writeFileSync(join(dir, 'ticket.md'), 'the body\n');
  try {
    await inStep((verb) => ({ body: verb === 'hub.get' ? '{"id":"wi_x"}' : '{"pending":["4.1"],"note":"recorded pending"}' }), async (env, seen) => {
      assert.deepEqual(await runPf(['step', 'hub', 'get', 'wi_x'], env), { code: 0, stdout: '{"id":"wi_x"}\n', stderr: '' });
      assert.deepEqual(await runPf(['step', 'hub', 'list', '--status', 'wrapped', '--attr', 'a=1', '--limit', '5'], env), {
        code: 0, stdout: '{"pending":["4.1"],"note":"recorded pending"}\n', stderr: '',
      });
      assert.deepEqual(JSON.parse(seen.at(-1)!.body), { verb: 'hub.list', args: { status: 'wrapped', bundle: '', attrs: ['a=1'], limit: 5 } });

      assert.deepEqual(await runPf(['step', 'hub', 'file', '--key', 'K1', '--lane', 'develop', '--goal', 'g', '--content', '@ticket.md', '--label', 'a', '--relation', 'after:wi_0'], env, { cwd: dir }), {
        code: 0, stdout: '4.1: recorded pending\n', stderr: '',
      });
      assert.deepEqual(JSON.parse(seen.at(-1)!.body), {
        verb: 'hub.file',
        args: { key: 'K1', lane: 'develop', goal: 'g', content: 'the body\n', priority: '', labels: ['a'], relations: [{ kind: 'after', from: 'wi_0' }] },
      });
      assert.deepEqual(await runPf(['step', 'hub', 'wrap-attrs', 'landing', '{"state":"landed"}'], env), { code: 0, stdout: '4.1: recorded pending\n', stderr: '' });

      const before = seen.length;
      for (const [argv, stderr] of [
        [['step', 'hub'], 'pf: step hub: expected get, list, file, attrs, wrap-attrs or batch\n'],
        [['step', 'hub', 'attrs', 'wi_x', '--set', 'integration', '{not json'], 'pf: step hub attrs --set integration is not valid JSON\n'],
        [['step', 'hub', 'attrs', 'wi_x', '--set', 'integration', '{}', '--if', 'integration.state'], 'pf: step hub attrs: --if "integration.state" is not <path>=<value>\n'],
        [['step', 'hub', 'move', 'wi_x'], 'pf: step hub: unknown verb "move" (get, list, file, attrs, wrap-attrs, batch)\n'],
      ] as const) {
        assert.deepEqual(await runPf([...argv], env), { code: 1, stdout: '', stderr });
      }
      for (const argv of [['step', '-h'], ['step', 'handoff', '--help'], ['step', 'recall', '--help'], ['step', 'memory', 'show', '-h'], ['step', 'hub', 'get', '-h'], ['step', 'hub', 'batch', '-h']]) {
        const h = await runPf(argv, env);
        assert.equal(h.code, 0, h.stderr);
        assert.equal(h.stderr, '');
        assert.match(h.stdout, /^usage: pf step handoff/);
      }
      assert.equal(seen.length, before);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
