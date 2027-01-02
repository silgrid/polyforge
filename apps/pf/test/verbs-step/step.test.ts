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

test('step recall, step remember, and actor boundaries enforce search-only queries, policy rules, and identity refusals', T, async () => {
  const hit = { items: [{ id: 'mem_1', type: 'experience.debug', title: 'sqlite busy' }], total: 1 };
  let reply: Answer = { body: JSON.stringify(hit) };
  await inStep(() => reply, async (env, seen) => {
    for (const [argv, wantType] of [
      [['step', 'recall', '--any', '--type', 'experience.*', 'sqlite', 'busy'], 'experience.*'],
      [['step', 'recall', '--any', 'sqlite', 'busy'], ''],
    ] as const) {
      const before = seen.length;
      assert.deepEqual(await runPf([...argv], env), {
        code: 0,
        stderr: '',
        stdout: '1 hit(s)\nID     TYPE              AUTHOR  WRITER  SUMMARY      UPDATED  TAGS\n-----  ----------------  ------  ------  -----------  -------  ----\nmem_1  experience.debug  -       -       sqlite busy           -\n',
      });
      assert.equal(seen.length, before + 1);
      assert.deepEqual(JSON.parse(seen.at(-1)!.body), { verb: 'recall', args: { q: 'sqlite busy', type: wantType, limit: 20, match: 'any' } });
    }

    const before = seen.length;
    const stepErr = (verb: string) =>
      `pf: DAEMON-403: pf ${verb} refused inside a workflow step: step agents hold no aihub access — a step's one entry is \`pf step\` (\`pf step recall\`, \`pf step memory show\`, \`pf step remember\`, \`pf step hub\`), which the daemon mediates (step mode: PF_WI_ID=wi_st and PF_DAEMON_ID=m-test are set — unset both if this is not a workflow step)\n`;
    const taskErr = (argv: readonly string[]) =>
      `pf: DAEMON-403: pf ${argv.join(' ')} refused inside a task agent: a task reads memories (\`pf recall\`, \`pf memory show\`) and watch snapshots (\`pf watch <wi> --once\`) only (PF_TASK_ID=t is set — unset it if this is not a task)\n`;
    const taskEnv = { PF_DAEMON_SOCKET: env.PF_DAEMON_SOCKET!, PF_DAEMON_ID: 'm-test', PF_TASK_ID: 't' };
    const butlerExpiredEnv = { PF_DAEMON_SOCKET: env.PF_DAEMON_SOCKET!, PF_ACTOR: 'butler' };

    for (const [argv, runEnv, stderr] of [
      [['step', 'recall'], env, 'pf: step recall: a query is required (a step searches only)\n'],
      [['step', 'recall', '--limit', '0', 'x'], env, 'pf: step recall: --limit must be 1..200\n'],
      [['step', 'recall', '--limit', '201', 'x'], env, 'pf: step recall: --limit must be 1..200\n'],
      [['step', 'remember', '--type', 'experience.debug', '--title', 't', 'b'], env, 'pf: step remember: refused — a workflow step writes only its experience.wrap summary (got type "experience.debug")\n'],
      [['step', 'remember', '--type', 'experience.wrap', 'b'], env, 'pf: step remember: refused — a title is required\n'],
      [['step', 'remember', '--type', 'experience.wrap', '--title', 't', 'token ghp_abcdefghijklmnopqrstuvwxyz0123'], env, 'pf: step remember: refused — the memory looks like it carries a credential value — name where the secret lives, never the value\n'],
      [['doctor'], env, stepErr('doctor')],
      [['file', 'create', '--project', 'p', '--goal', 'g'], env, stepErr('file')],
      [['queue', '--project', 'p'], env, stepErr('queue')],
      [['cancel', 'wi_x'], env, stepErr('cancel')],
      [['recall', '--project', 'p', 'x'], env, stepErr('recall')],
      [['memory', 'show', 'm1'], env, stepErr('memory')],
      [['remember', '--project', 'p', '--type', 'fact.note', 'x'], env, stepErr('remember')],
      [['msg', 'inbox', '--unread'], env, stepErr('msg')],
      [['msg', 'ack', '--id', 'm1'], env, stepErr('msg')],
      [['watch', '--bus', '--once'], env, 'pf: DAEMON-403: host and event watch are not available to dispatched agents\n'],
      [['run', 'start', 'w'], taskEnv, taskErr(['run', 'start', 'w'])],
      [['step', 'handoff', '--body', '@missing', '--status', 'done'], taskEnv, taskErr(['step', 'handoff', '--body', '@missing', '--status', 'done'])],
      [['msg', 'inbox'], taskEnv, taskErr(['msg', 'inbox'])],
      [['msg', 'send', '--to', 'butler', '--text', 'hello'], taskEnv, taskErr(['msg', 'send', '--to', 'butler', '--text', 'hello'])],
      [['watch', '--host'], taskEnv, 'pf: DAEMON-403: host and event watch are not available to dispatched agents\n'],
      [['run', 'show', 'w'], butlerExpiredEnv, 'pf: DAEMON-403: 这个会话推进的工单或运行已经结束，它的 pf 用不了了：照记得的和运行目录里的文件回答，怎么结束的看那里 ledger.jsonl 的最后一行\n'],
    ] as const) {
      assert.deepEqual(await runPf([...argv], runEnv), { code: 1, stdout: '', stderr }, argv.join(' '));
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
  let handoffReply: Answer = { body: '{"status":"done","step":"build"}' };
  let planReply: Answer = { body: '{"commands":[]}' };
  let beginReply: Answer = { body: JSON.stringify({ id: '1', path: log, cwd: dir }) };
  let endReply: ((exit: number) => Answer) = (exit) => ({ body: JSON.stringify({ id: '1', exit }) });
  const st = await fakeStation((req) => {
    if (req.method === 'POST' && req.path === '/step/handoff') return handoffReply;
    if (req.method === 'POST' && req.path === '/step/plan') return planReply;
    if (req.method === 'POST' && req.path === '/step/run') {
      const body = JSON.parse(req.body) as { phase: string; exit?: number };
      if (body.phase === 'begin') return beginReply;
      if (body.phase === 'end') return endReply(body.exit ?? -1);
    }
    throw new Error(`unexpected ${req.method} ${req.path}`);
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
      [['step', 'plan', '--label', 'unit'], 'pf: Unknown option \'--label\'. To specify a positional argument starting with a \'-\', place it at the end of the command after \'--\', as in \'-- "--label"\n'],
      [['step', 'plan', '--tier'], "pf: Option '--tier <value>' argument missing\n"],
      [['step', 'run', 'true'], 'pf: Expected -- <command>\n'],
      [['step', 'run', '--heavy', '--'], 'pf: Expected -- <command>\n'],
      [['step', 'run', 'arg', '--', 'true'], 'pf: Unexpected step run argument\n'],
      [['step', 'run', '--bad', '--', 'true'], 'pf: Unknown option \'--bad\'. To specify a positional argument starting with a \'-\', place it at the end of the command after \'--\', as in \'-- "--bad"\n'],
      [['step', 'run', '--label', '--', 'true'], "pf: Option '--label <value>' argument missing\n"],
    ] as const) {
      assert.deepEqual(await runPf([...argv], env), { code: 1, stdout: '', stderr }, argv.join(' '));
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

    planReply = { status: 500, body: '{"code":"DAEMON-500","detail":"Unknown repository: none"}' };
    assert.deepEqual(await runPf(['step', 'plan', '--repo', 'none'], env), {
      code: 2, stdout: '', stderr: 'pf: DAEMON-500: Unknown repository: none\n',
    });

    let before = st.seen.length;
    assert.deepEqual(await runPf(['step', 'run', '--repo', 'app', '--expect', 'pass', '--label', 'fast', '--', 'true'], env), {
      code: 0, stdout: '{"id":"1","exit":0}\n', stderr: '',
    });
    const okReqs = st.seen.slice(before).map(r => JSON.parse(r.body) as Record<string, unknown>);
    assert.equal(okReqs.length, 2);
    assert.equal(okReqs[0]!.phase, 'begin');
    assert.equal(okReqs[0]!.repo, 'app');
    assert.equal(okReqs[0]!.expect, 'pass');
    assert.equal(okReqs[0]!.label, 'fast');
    assert.deepEqual(okReqs[0]!.argv, ['true']);
    assert.deepEqual(okReqs[1], { phase: 'end', id: '1', exit: 0 });

    before = st.seen.length;
    assert.deepEqual(await runPf(['step', 'run', '--heavy', '--label', 'unit', '--unit', 'parser', '--expect', 'fail', '--', 'sh', '-c', 'exit 3'], env), {
      code: 3, stdout: '{"id":"1","exit":3}\n', stderr: '',
    });
    const failReqs = st.seen.slice(before).map(r => JSON.parse(r.body) as Record<string, unknown>);
    assert.equal(failReqs[0]!.heavy, true);
    assert.equal(failReqs[0]!.unit, 'parser');
    assert.deepEqual(failReqs[1], { phase: 'end', id: '1', exit: 3 });

    before = st.seen.length;
    assert.deepEqual(await runPf(['step', 'run', '--', './absent'], env), {
      code: 127, stdout: '{"id":"1","exit":127}\n', stderr: '',
    });
    assert.deepEqual(JSON.parse(st.seen.slice(before)[1]!.body), { phase: 'end', id: '1', exit: 127 });

    before = st.seen.length;
    beginReply = { status: 500, body: '{"code":"DAEMON-500","detail":"Invalid expectation"}' };
    assert.deepEqual(await runPf(['step', 'run', '--expect', 'invalid', '--', 'printf', 'forbidden'], env), {
      code: 2, stdout: '', stderr: 'pf: DAEMON-500: Invalid expectation\n',
    });
    assert.equal(st.seen.slice(before).length, 1);

    before = st.seen.length;
    beginReply = { body: JSON.stringify({ id: '1', path: log, cwd: dir }) };
    endReply = () => ({ status: 500, body: '{"code":"DAEMON-500","detail":"Unknown command"}' });
    assert.deepEqual(await runPf(['step', 'run', '--label', 'review', '--', 'printf', 'receipt'], env), {
      code: 2, stdout: '', stderr: 'pf: DAEMON-500: Unknown command\n',
    });
    assert.equal(st.seen.slice(before).length, 2);

    beginReply = { body: JSON.stringify({ waiting: 'exclusive gate' }) };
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
  writeFileSync(join(dir, 'ops.json'), '[{"verb":"file","key":"K1"}]');
  try {
    await inStep((verb) => ({ body: verb === 'hub.get' ? '{"id":"wi_x"}' : '{"pending":["4.1"],"note":"recorded pending"}' }), async (env, seen) => {
      const calls: { argv: string[]; verb: string; args: Record<string, unknown>; stdout: string }[] = [
        { argv: ['step', 'hub', 'get', 'wi_x'], verb: 'hub.get', args: { wi: 'wi_x' }, stdout: '{"id":"wi_x"}\n' },
        {
          argv: ['step', 'hub', 'list', '--status', 'wrapped', '--attr', 'a=1', '--attr', 'b=2', '--limit', '5'],
          verb: 'hub.list', args: { status: 'wrapped', bundle: '', attrs: ['a=1', 'b=2'], limit: 5 },
          stdout: '{"pending":["4.1"],"note":"recorded pending"}\n',
        },
        {
          argv: ['step', 'hub', 'file', '--key', 'K1', '--lane', 'develop', '--goal', 'g', '--content', '@ticket.md', '--label', 'a', '--label', 'b', '--relation', 'after:wi_0'],
          verb: 'hub.file',
          args: { key: 'K1', lane: 'develop', goal: 'g', content: 'the body\n', priority: '', labels: ['a', 'b'], relations: [{ kind: 'after', from: 'wi_0' }] },
          stdout: '4.1: recorded pending\n',
        },
        {
          argv: ['step', 'hub', 'attrs', 'key:K1', '--set', 'integration', '{"state":"merged"}', '--if', 'a=1', '--if', 'b=2'],
          verb: 'hub.attrs', args: { target: 'key:K1', name: 'integration', value: { state: 'merged' }, if: { a: '1', b: '2' }, per_owner: '' },
          stdout: '4.1: recorded pending\n',
        },
        {
          argv: ['step', 'hub', 'attrs', 'wi_y', '--per-owner', '2026-11-11T10:00:00Z', '--set', 'integration', '@ops.json'],
          verb: 'hub.attrs', args: { target: 'wi_y', name: 'integration', value: [{ verb: 'file', key: 'K1' }], if: {}, per_owner: '2026-11-11T10:00:00Z' },
          stdout: '4.1: recorded pending\n',
        },
        {
          argv: ['step', 'hub', 'wrap-attrs', 'landing', '{"state":"landed"}'],
          verb: 'hub.wrap-attrs', args: { name: 'landing', value: { state: 'landed' } },
          stdout: '4.1: recorded pending\n',
        },
      ];
      for (const c of calls) {
        const before = seen.length;
        assert.deepEqual(await runPf(c.argv, env, { cwd: dir }), { code: 0, stdout: c.stdout, stderr: '' }, c.argv.join(' '));
        assert.equal(seen.length, before + 1);
        assert.deepEqual(JSON.parse(seen.at(-1)!.body), { verb: c.verb, args: c.args }, c.argv.join(' '));
      }

      const before = seen.length;
      for (const [argv, stderr] of [
        [['step', 'hub'], 'pf: step hub: expected get, list, file, attrs, wrap-attrs or batch\n'],
        [['step', 'hub', 'attrs', 'wi_x', '--set', 'integration', '{not json'], 'pf: step hub attrs --set integration is not valid JSON\n'],
        [['step', 'hub', 'attrs', 'wi_x', '--set', 'integration', '{}', '--if', 'integration.state'], 'pf: step hub attrs: --if "integration.state" is not <path>=<value>\n'],
        [['step', 'hub', 'move', 'wi_x'], 'pf: step hub: unknown verb "move" (get, list, file, attrs, wrap-attrs, batch)\n'],
      ] as const) {
        assert.deepEqual(await runPf([...argv], env), { code: 1, stdout: '', stderr });
      }
      const retired = await runPf(['step', 'hub', 'list', '--integration', 'landed'], env);
      assert.equal(retired.code, 1);
      assert.equal(retired.stdout, '');
      assert.ok(retired.stderr.startsWith('flag provided but not defined: -integration\n'), retired.stderr);

      const expectedUsage = [
        'pf step handoff --status <done|fail|ask> --body @file',
        'pf step run [--label L] [--unit ID] [--repo R] [--expect pass|fail] [--heavy] [--exclusive] -- <command>',
        'pf step plan [--tier fast|light|full] [--repo R] [--check-carries]',
        'pf step plan --base <commit>',
        'pf step recall [--type T] [--tags a,b] [--limit N] [--any] <query>',
        'pf step memory show <id> [--max-bytes N]',
        'pf step remember --type experience.wrap --title S',
        'pf step hub get <wi>',
        'pf step hub list [--status S] [--bundle L]',
        'pf step hub file --key K --lane L --goal G',
        'pf step hub attrs <wi | key:K> --set <key>',
        'pf step hub wrap-attrs <name>',
        'pf step hub batch <@ops.json | - (stdin)>',
        'pf step note --kind',
        'pf step followup --title',
      ];
      for (const argv of [['step', '-h'], ['step', 'handoff', '--help'], ['step', 'recall', '--help'], ['step', 'memory', 'show', '-h'], ['step', 'hub', 'get', '-h'], ['step', 'hub', 'batch', '-h']]) {
        const h = await runPf(argv, env);
        assert.equal(h.code, 0, h.stderr);
        assert.equal(h.stderr, '');
        for (const fragment of expectedUsage) assert.ok(h.stdout.includes(fragment), `${argv.join(' ')} missing ${fragment}`);
      }
      assert.equal(seen.length, before);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
