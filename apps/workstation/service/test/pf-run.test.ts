// carries: apps/workstation/service/pf-run.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createPf, engineDown, offlinePf, pfArgv, pfConcurrency, pfOutcome, pfStdin, requestAborted } from '../pf-run.ts';
import type { PfCall, PfResult } from '../pf-run.ts';

const T = { timeout: 30_000 };
const bytes = (text: string) => Buffer.from(text, 'utf8');
const ok: PfResult = { kind: 'json', value: { status: 'applied' } };

test('pfOutcome: a success parses stdout only; refusals carry the envelope code, detail, extra and the lines said before it', T, () => {
  assert.deepEqual(pfOutcome(bytes('{"status":"applied"}\n'), 'note: no [workspace] mapping is configured\n', 0), ok);
  assert.deepEqual(pfOutcome(bytes(''), 'answer: recorded for wi_1 step build\nsecond context line\n' +
    '{"code":"DAEMON-409","detail":"wake failed","extra":{"reason":"WAKE_TIMEOUT","job":"wi_1"}}\n', 1),
  { kind: 'refused', code: 'DAEMON-409', detail: 'wake failed', exit: 1,
    context: 'answer: recorded for wi_1 step build\nsecond context line', extra: { reason: 'WAKE_TIMEOUT', job: 'wi_1' } });
  assert.deepEqual(pfOutcome(bytes(''), 'pf: msg send: --to (or --conversation) and --text are required\n', 1),
    { kind: 'refused', detail: 'msg send: --to (or --conversation) and --text are required', exit: 1 });
  assert.deepEqual(pfOutcome(bytes('{"ok":false,"lanes":[]}\n'), '', 1), { kind: 'refused', detail: 'pf 以状态 1 退出。', exit: 1, value: { ok: false, lanes: [] } });
  assert.deepEqual(pfOutcome(bytes('not json'), '', 0), { kind: 'refused', detail: 'pf 返回了无法解析的输出。', exit: 0 });
  assert.deepEqual(pfOutcome(bytes(''), '', 0), { kind: 'refused', detail: 'pf 返回了无法解析的输出。', exit: 0 });
  assert.deepEqual(pfOutcome(Buffer.from([0xff, 0x7b, 0x7d]), '', 0), { kind: 'refused', detail: 'pf 返回了无法解析的输出。', exit: 0 });
  assert.deepEqual(pfOutcome(bytes(''), '', 2), { kind: 'refused', detail: 'pf 以状态 2 退出。', exit: 2 });
  // An envelope without a detail reads as its code; control characters never reach the detail.
  assert.deepEqual(pfOutcome(bytes(''), '{"code":"CORE-404"}\n', 1), { kind: 'refused', code: 'CORE-404', detail: 'CORE-404', exit: 1 });
  assert.deepEqual(pfOutcome(bytes(''), '{"code":"AUTH-403","detail":"a\\u0007b"}\n', 1), { kind: 'refused', code: 'AUTH-403', detail: 'a b', exit: 1 });
});

test('pfOutcome redacts the secret from the detail and the context, and nothing else', T, () => {
  const said = 'saw fixture-token-value\n{"code":"DAEMON-409","detail":"rejected fixture-token-value"}\n';
  assert.deepEqual(pfOutcome(bytes(''), said, 1, 'fixture-token-value\n'),
    { kind: 'refused', code: 'DAEMON-409', detail: 'rejected [redacted]', exit: 1, context: 'saw [redacted]' });
  const plain = pfOutcome(bytes(''), 'saw c\n{"code":"DAEMON-409","detail":"rejected c"}\n', 1);
  assert.ok(plain.kind === 'refused' && plain.detail === 'rejected c' && plain.context === 'saw c', JSON.stringify(plain));
});

test('every call has its equivalent pf command line; an api key, a repo list or a body ride stdin, never argv', T, () => {
  const p = 'cell-1';
  const table: [PfCall, string[]][] = [
    [{ verb: 'cell list' }, ['--json', 'cell', 'list']],
    [{ verb: 'cell add', profile: 'second', server: 'https://hub.example', modelSource: 'shared-default', apiKey: 'k-1' },
      ['--json', 'cell', 'add', 'second', '--server', 'https://hub.example', '--model-source', 'shared-default']],
    [{ verb: 'cell rotate-key', profile: 'default', apiKey: 'k-2' }, ['--json', 'cell', 'rotate-key', 'default']],
    [{ verb: 'cell remove', profile: 'second' }, ['--json', 'cell', 'remove', 'second']],
    [{ verb: 'config list', profile: p }, ['--profile', p, '--json', 'config', 'list']],
    [{ verb: 'config list', host: true }, ['--json', 'config', 'list', '--host']],
    [{ verb: 'config get', profile: p, key: 'user_id' }, ['--profile', p, '--json', 'config', 'get', 'user_id']],
    [{ verb: 'config set', host: true, key: 'step_tiers.strong', value: '["pi:a/b"]', expectHash: 'h' },
      ['--json', 'config', 'set', 'step_tiers.strong', '["pi:a/b"]', '--host', '--expect-hash', 'h']],
    [{ verb: 'config unset', profile: p, key: 'memory_policy.x.record', workspace: '/w', expectHash: 'h' },
      ['--profile', p, '--json', 'config', 'unset', 'memory_policy.x.record', '--workspace', '/w', '--expect-hash', 'h']],
    [{ verb: 'init', path: '/w' }, ['--json', 'init', '/w']],
    [{ verb: 'init', profile: p, path: '/w' }, ['--profile', p, '--json', 'init', '/w']],
    [{ verb: 'version' }, ['--json', 'version']],
    [{ verb: 'workflows', cwd: '/w' }, ['--json', 'workflows', '--cwd', '/w']],
    [{ verb: 'workflows validate', workspace: '/w' }, ['--json', 'workflows', 'validate', '--workspace', '/w']],
    [{ verb: 'workflows validate', lane: '/w/l' }, ['--json', 'workflows', 'validate', '/w/l']],
    [{ verb: 'workflows check', lane: '/w/l', cwd: '/w' }, ['--json', 'workflows', 'check', '/w/l', '--cwd', '/w']],
    [{ verb: 'workflows show', lane: 'develop', cwd: '/w' }, ['--json', 'workflows', 'show', 'develop', '--cwd', '/w']],
    [{ verb: 'workflows simulate', lane: '/w/l', scenario: '/w/l/tests', auto: true },
      ['--json', 'workflows', 'simulate', '/w/l', '--scenario', '/w/l/tests', '--auto']],
    [{ verb: 'whoami', profile: p }, ['--profile', p, '--json', 'whoami']],
    [{ verb: 'projects list', profile: p, showDeactivated: true }, ['--profile', p, '--json', 'projects', 'list', '--show-deactivated']],
    [{ verb: 'projects create', profile: p, name: 'demo', description: '-x' }, ['--profile', p, '--json', 'projects', 'create', '--name=demo', '--description=-x']],
    [{ verb: 'projects members set-role', profile: p, project: 'demo', user: 'usr_a', role: 'viewer' },
      ['--profile', p, '--json', 'projects', 'members', 'set-role', 'demo', '--user=usr_a', '--role=viewer']],
    [{ verb: 'projects members remove', profile: p, project: 'demo', user: 'usr_a' },
      ['--profile', p, '--json', 'projects', 'members', 'remove', 'demo', '--user=usr_a']],
    [{ verb: 'projects patch', profile: p, project: 'demo', repos: [{ name: 'r', url: 'u' }] }, ['--profile', p, '--json', 'projects', 'patch', 'demo', '--repos-json=-']],
    [{ verb: 'msg history', profile: p, conversation: 'c1', before: '9223372036854775807', limit: 50 },
      ['--profile', p, '--json', 'msg', 'list', '--conversation', 'c1', '--before', '9223372036854775807', '--limit', '50']],
    [{ verb: 'msg send', profile: p, to: 'usr_a', text: '-hi' }, ['--profile', p, '--json', 'msg', 'send', '--to', 'usr_a', '--text', '-hi']],
    [{ verb: 'msg group create', profile: p, name: 'g', members: ['usr_a', 'usr_b'] },
      ['--profile', p, '--json', 'msg', 'group', 'create', '--name', 'g', '--member', 'usr_a', '--member', 'usr_b']],
    [{ verb: 'recall', profile: p, project: 'polyforge', limit: 20, sort: 'updated', after: 'cur' },
      ['--profile', p, '--json', 'recall', '--project', 'polyforge', '--limit', '20', '--sort', 'updated', '--after', 'cur']],
    [{ verb: 'recall', profile: p, project: 'polyforge', limit: 200, query: 'deploy' }, ['--profile', p, '--json', 'recall', '--project', 'polyforge', '--limit', '200', 'deploy']],
    [{ verb: 'queue', profile: p, project: 'polyforge', status: 'running', limit: 50, after: 'c' },
      ['--profile', p, '--json', 'queue', '--project', 'polyforge', '--summary', '--status', 'running', '--limit', '50', '--after', 'c']],
    [{ verb: 'file create', profile: p, project: 'polyforge', goal: '-g', bundle: 'develop', content: 'body' },
      ['--profile', p, '--json', 'file', 'create', '--project=polyforge', '--goal=-g', '--bundle=develop', '--content=-']],
    [{ verb: 'watch', profile: p, wi: 'wi_1' }, ['--profile', p, '--json', 'watch', 'wi_1', '--once']],
    [{ verb: 'watch transcript', profile: p, wi: 'wi_1', selection: { step: 'build', round: '2', after: '0', limit: '50' } },
      ['--profile', p, '--json', 'watch', 'wi_1', '--transcript', '--step', 'build', '--round', '2', '--after', '0', '--limit', '50']],
    [{ verb: 'override write', profile: p, wi: 'wi_1', step: 'build', action: { models: 'pi:a/b,claude:opus:high' } },
      ['--profile', p, '--json', 'override', 'wi_1', '--step=build', '--models=pi:a/b,claude:opus:high']],
    [{ verb: 'override write', profile: p, wi: 'wi_1', step: 'build', action: { clearModels: true } },
      ['--profile', p, '--json', 'override', 'wi_1', '--step=build', '--clear-models']],
    [{ verb: 'answer', profile: p, wi: 'wi_1', text: '-yes' }, ['--profile', p, '--json', 'answer', 'wi_1', '--text=-yes']],
  ];
  for (const [call, argv] of table) assert.deepEqual(pfArgv(call), argv, call.verb);
  assert.deepEqual(pfStdin({ verb: 'cell add', profile: 'second', server: 's', modelSource: 'shared-default', apiKey: 'k-1' }), { stdin: 'k-1\n', secret: 'k-1' });
  assert.deepEqual(pfStdin({ verb: 'projects patch', profile: p, project: 'demo', repos: [{ name: 'r', url: 'u', description: 'd' }] }),
    { stdin: '[{"name":"r","url":"u","description":"d"}]' });
  assert.deepEqual(pfStdin({ verb: 'file create', profile: p, project: 'x', goal: 'g', content: '@/etc/passwd' }), { stdin: '@/etc/passwd' });
  assert.deepEqual(pfStdin({ verb: 'whoami', profile: p }), {});
  for (const [call] of table) assert.ok(!pfArgv(call).some(arg => /k-[12]/.test(arg)), `${call.verb}: no api key on the command line`);
});

test('at most pfConcurrency calls run at once service-wide; the calls beyond wait their turn instead of failing', T, async () => {
  assert.equal(pfConcurrency, 8);
  let current = 0;
  let peak = 0;
  const pf = createPf(async () => {
    current++;
    peak = Math.max(peak, current);
    await new Promise(resolve => setTimeout(resolve, 30));
    current--;
    return ok;
  });
  const calls = 3 * pfConcurrency;
  const results = await Promise.all(Array.from({ length: calls }, () => pf.call({ verb: 'version' }, { cwd: '/' })));
  assert.deepEqual(results, Array.from({ length: calls }, () => ok));
  assert.equal(peak, pfConcurrency);
  assert.equal(current, 0);
});

test('a queued call leaves the queue when its signal aborts: it never runs, and the calls behind it keep their order', T, async () => {
  const ran: string[] = [];
  const pf = createPf(async (call, { deadline }) => {
    if (call.verb === 'task show') {
      ran.push(call.id);
      return ok;
    }
    await new Promise(resolve => deadline.addEventListener('abort', resolve, { once: true }));
    return ok;
  });
  // Every slot busy for about a second (each holder answers at its time limit).
  const busy = Array.from({ length: pfConcurrency }, () => pf.call({ verb: 'version' }, { cwd: '/', timeoutMs: 1000 }));
  const gone = new AbortController();
  const started = performance.now();
  const dropped = pf.call({ verb: 'task show', profile: 'c', id: 'dropped' }, { cwd: '/', signal: gone.signal });
  const kept = pf.call({ verb: 'task show', profile: 'c', id: 'kept' }, { cwd: '/', signal: new AbortController().signal });
  setTimeout(() => gone.abort(), 100);
  await assert.rejects(dropped, { name: 'AbortError' });
  assert.ok(performance.now() - started < 800, 'the aborted call left the queue at once, not when a slot freed');
  // Aborted before it asked: it is not queued at all.
  await assert.rejects(pf.call({ verb: 'task show', profile: 'c', id: 'late' }, { cwd: '/', signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.deepEqual(await kept, ok);
  await Promise.all(busy);
  assert.deepEqual(ran, ['kept']);
});

test('an abort after the call started does not stop it; past its time limit it answers timedOut and its deadline aborts', T, async () => {
  let deadlines: AbortSignal[] = [];
  const pf = createPf(async (call, { deadline }) => {
    deadlines.push(deadline);
    await new Promise(resolve => setTimeout(resolve, call.verb === 'version' ? 100 : 5000));
    return ok;
  });
  const abort = new AbortController();
  const pending = pf.call({ verb: 'version' }, { cwd: '/', timeoutMs: 5000, signal: abort.signal });
  setTimeout(() => abort.abort(), 20);
  assert.deepEqual(await pending, ok);
  assert.equal(deadlines[0].aborted, false);
  deadlines = [];
  assert.deepEqual(await pf.call({ verb: 'cell list' }, { cwd: '/', timeoutMs: 200 }),
    { kind: 'refused', detail: 'pf 未在时限内返回。', exit: null, timedOut: true });
  assert.equal(deadlines[0].aborted, true);
});

test('offlinePf answers that the engine is not running, for every call', T, async () => {
  assert.deepEqual(await offlinePf().call({ verb: 'cell list' }, { cwd: '/' }), engineDown);
  assert.deepEqual(engineDown, { kind: 'refused', code: 'DAEMON-410', detail: 'the station engine is not running', exit: 1 });
});

test('requestAborted: aborted when the client goes before the answer, never after a finished one', T, async t => {
  const signals: AbortSignal[] = [];
  const server = createServer((req, res) => {
    signals.push(requestAborted(res));
    if (req.url === '/answer') res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => request({ host: '127.0.0.1', port, path: '/answer' }, res => {
    res.resume();
    res.on('end', resolve);
  }).on('error', reject).end());
  const left = request({ host: '127.0.0.1', port, path: '/hang' });
  left.on('error', () => {});
  left.end();
  while (signals.length < 2) await new Promise(resolve => setTimeout(resolve, 10));
  left.destroy();
  await once(signals[1], 'abort');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, true);
});
