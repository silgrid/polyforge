// carries: apps/station/src/production.ts, apps/station/src/services.ts, apps/station/src/engine/*, apps/pf/src/verbs/workflows/**, packages/workflow/src/engine/*, packages/messaging/src/mailbox/*, workflows/_butler/run.md
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import type { WorkflowRun } from '@polyforge/contract';
import { eventually, later } from '../../../test/fixtures/teardown.ts';
import { call, fixtureKey, nativeHost, repo } from './fixtures/native-host.ts';

const body = '写好一页，审过才算完。';
const lane = `---
lane: note
format: 1
summary: 边写边审，写成一页说明
done: [{file: artifacts/note.md}, {handoff: verdict}]
steps:
  - {id: write, run: session, brief: steps/write.md, owes: [{file: artifacts/note.md}]}
  - {id: check, run: session, brief: steps/check.md, back: [write], owes: [{handoff: verdict}]}
---
${body}
`;
type Row = { kind: 'launch' | 'input' | 'held'; id: string; pid: number; text: string; old: number[]; run?: string; step?: string };
type Typed = { code: number; stdout: string; stderr: string };

async function world(t: TestContext) {
  const host = await nativeHost(t, false), { dir, home, config, ws, env } = host;
  const control = join(dir, 'c'), claude = join(dir, 'claude'), custom = join(home, '.local/share/polyforge/custom-workflows/note');
  for (const made of [control, join(custom, 'steps')]) await mkdir(made, { recursive: true });
  await appendFile(join(config, 'config.toml'), '[host]\ndefault_models = ["claude:opus"]\n');
  await writeFile(join(custom, 'LANE.md'), lane);
  for (const step of ['write', 'check']) await writeFile(join(custom, 'steps', `${step}.md`), `${step} 的说明。\n`);
  await writeFile(claude, `#!/bin/sh\nexec '${process.execPath}' '${join(repo, 'apps/station/test/fixtures/typing-claude.mjs')}' '${control}' "$@"\n`, { mode: 0o755 });
  Object.assign(env, { PF_STATION_CLAUDE: claude });
  const rows = async () => (await readFile(join(control, 'log.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Row);
  later(t, async () => { for (const { pid } of await rows()) try { process.kill(pid, 'SIGKILL'); } catch {} });
  const tell = async (pid: number, ...words: string[]) => {
    const socket = connect(join(control, String(pid)));
    socket.write(`${JSON.stringify(words)}\n`);
    return JSON.parse(await text(socket)) as Typed;
  };
  const launched = async (run: string, step?: string) => (await rows()).findLast(row => row.kind === 'launch' && row.run === run && row.step === step);
  return { ...host, rows, tell,
    pf: async (pid: number, ...typed: string[]) => {
      const { code, stdout, stderr } = await tell(pid, 'pf', ...typed);
      assert.equal(code, 0, `${typed.join(' ')}: ${stderr}`);
      return stdout;
    },
    async opener() {
      const base = `http://127.0.0.1:${env.PF_STATION_PORT}`;
      const post = async (path: string, input: unknown, cookie = '') => {
        const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, cookie }, body: JSON.stringify(input) });
        assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`);
        return res;
      };
      const cookie = (await post('/api/web-auth', { password: fixtureKey })).headers.get('set-cookie')!.split(';', 1)[0]!;
      const { sessionId } = await (await post('/api/agent/new', { type: 'ensure_session', harness: 'claude', cwd: ws }, cookie)).json() as { sessionId: string };
      await post(`/api/agent/${sessionId}`, { type: 'prompt', message: '开 note' }, cookie);
      return sessionId;
    },
    async input(of: { id: string } | { run: string; step?: string }, words: RegExp, after = 0) {
      let found!: Row;
      await eventually(async () => {
        const all = await rows(), id = 'id' in of ? of.id : (await launched(of.run, of.step))?.id;
        const at = all.findIndex((row, index) => index >= after && row.id === id && row.kind !== 'launch' && words.test(row.text));
        assert.ok(at !== -1, `${JSON.stringify(of)} has not read ${words}: ${JSON.stringify(all.slice(-4).map(row => ({ ...row, text: row.text?.slice(0, 200) })))}`);
        found = all[at]!;
      });
      return found;
    } };
}
const address = (words: string, member: string) => new RegExp(`${member}[^\\n]*?(agent:[0-9a-f-]+@localhost)`).exec(words)![1]!;

test('a host without AIHub runs a workflow to its end through a paused stop, a letter caught by the stop, and a crash', { timeout: 240_000 }, async t => {
  const w = await world(t), wi = 'run_1', executor = { run: wi }, writer = { run: wi, step: 'write' }, checker = { run: wi, step: 'check' };
  const dispatch = async (kind: RegExp, step: string, after = 0) => {
    const it = await w.input(executor, kind, after);
    await w.pf(it.pid, 'agent', 'start', '--role', 'step', wi, step, '--resume');
    await w.tell(it.pid, 'settle');
    return it;
  };
  const handoff = async (pid: number, words: string) => {
    const file = join(w.dir, 'body.md');
    await writeFile(file, words);
    await w.tell(pid, 'pf', 'step', 'handoff', '--status', 'done', '--body', `@${file}`).catch(() => undefined);
  };
  let end = await w.start(), mark = 0;
  const again = async (signal?: 'SIGKILL') => {
    await end(signal);
    mark = (await w.rows()).length;
    end = await w.start();
  };

  const opener = await w.opener(), asked = await w.input({ id: opener }, /开 note/);
  const { dir } = JSON.parse(await w.pf(asked.pid, '--json', 'workflow', 'start', 'note')) as WorkflowRun;
  await w.tell(asked.pid, 'settle');
  const first = await dispatch(/"kind":"run.opened"/, 'write');
  assert.ok(first.text.includes((await readFile(join(w.release, 'workflows/_butler/run.md'), 'utf8')).trim()));
  assert.ok(first.text.includes(body));

  const write = await w.input(writer, /write 的说明/);
  await w.pf(write.pid, 'msg', 'send', '--to', address(write.text, 'check'), '--text', '先看看开头');
  const woken = await w.input(checker, /先看看开头/);
  assert.equal((await call(w.socket, '/ops/pause', 'POST')).status, 200);
  await again();
  const resumed = await dispatch(/"kind":"run.recovered"/, 'write', mark);
  assert.equal(resumed.id, first.id);
  const goes = await w.input(writer, /./, mark);
  assert.equal(goes.id, write.id);

  await w.pf(goes.pid, 'msg', 'send', '--to', address(write.text, 'check'), '--text', '再看一眼');
  const reading = await w.input(checker, /再看一眼/, mark);
  assert.equal(reading.id, woken.id);
  await w.tell(reading.pid, 'hold');
  const cut = w.tell(goes.pid, 'pf', 'msg', 'send', '--to', address(write.text, 'check'), '--text', '结尾也改了').catch(() => undefined);
  assert.equal((await w.input(checker, /结尾也改了/, mark)).kind, 'held');
  await again();
  await cut;
  await w.input(checker, /结尾也改了/, mark);

  await dispatch(/"kind":"run.recovered"/, 'write', mark);
  await writeFile(join(dir, 'artifacts', 'note.md'), '一页。\n');
  await handoff((await w.input(writer, /./, mark)).pid, '写了。');
  await dispatch(/"kind":"step.handed_off"/, 'check', mark);
  const checking = await w.input(checker, /当前步骤 check/, mark);
  assert.equal((await w.rows()).slice(mark).filter(row => row.kind !== 'launch' && row.id === woken.id && row.text.includes('结尾也改了')).length, 1);
  await w.tell(checking.pid, 'linger');
  await again('SIGKILL');
  await dispatch(/"kind":"run.recovered"/, 'check', mark);
  const last = await w.input(checker, /./, mark);
  assert.equal(last.id, woken.id);
  assert.notEqual(last.pid, checking.pid);
  assert.deepEqual((await w.rows()).find(row => row.kind === 'launch' && row.pid === last.pid)!.old, []);
  await handoff(last.pid, '---\nverdict: 可以\n---\n看过了。');
  const closing = await w.input(executor, /"kind":"step.handed_off"/, mark);
  const { step, round } = JSON.parse(await w.pf(closing.pid, 'run', 'show', wi)) as { step: string; round: number };
  await w.pf(closing.pid, 'run', 'decide', wi, '--done', '--why', '写好了，审过', '--expect', `${step}@${round}`);
  await w.input({ id: opener }, /做完了：写好了，审过/, mark);
  await end();
});
