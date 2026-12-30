// carries: apps/station/src/engine/{runs,routes,station}.ts, apps/station/src/{services,local}.ts, packages/workflow/src/engine/runs.ts, packages/execution/src/station/ticket-mail.ts, packages/execution/src/ticket-only.ts, packages/messaging/src/mailbox/*, packages/messaging/src/{directory,local-mail}.ts, packages/session/src/service/pages.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { WorkflowRun } from '@polyforge/contract';
import { run } from '@polyforge/pf/kernel';
import type { Adapter } from '@polyforge/session/host';
import { saveAgent } from '../../../../test/fixtures/agents.ts';
import { eventually, later } from '../../../../test/fixtures/teardown.ts';
import { createEngine } from '../../src/engine/index.ts';
import { parseEngineArgs } from '../../src/engine/launch.ts';
import { owner, stationServices } from '../../src/services.ts';

const T = { timeout: 120_000 };
const builtins = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const lane = `---
lane: note
format: 1
summary: 边写边审，写成一页说明
max_rework: 2
params: {topic: ""}
done: [{file: artifacts/note.md}, {handoff: verdict}]
steps:
  - {id: write, run: session, brief: steps/write.md, owes: [{file: artifacts/note.md}]}
  - {id: check, run: session, brief: steps/check.md, back: [write], owes: [{handoff: verdict}]}
---
写好一页，审过才算完。
`;
type Live = { id: string; env: Record<string, string>; prompts: string[]; seen: number; closed: boolean; settle(): void; exit(): void };

async function world(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-run-'));
  later(t, () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const ws = join(root, 'ws'), data = join(root, 'data'), home = join(root, 'home'), sock = join(root, 's'), bin = join(root, 'bin');
  const config = join(home, '.config', 'polyforge', 'config.toml'), custom = join(data, 'custom-workflows', 'note');
  for (const dir of [ws, join(config, '..'), join(custom, 'steps'), bin]) await mkdir(dir, { recursive: true });
  const asked: string[] = [];
  const aihub = createServer((req, res) => { asked.push(req.url!); res.writeHead(404, { 'content-type': 'application/json' }).end('{"code":"CORE-404","error":"no such ticket"}'); });
  await new Promise<void>(resolve => aihub.listen(0, '127.0.0.1', resolve));
  later(t, () => aihub.close());
  const server = `http://127.0.0.1:${(aihub.address() as AddressInfo).port}`;
  await writeFile(config, `[hub.default]\nserver = "${server}"\nuser_id = "usr_owner"\n[host]\ndefault_models = ["pi:fixture/one"]\n[workspace."${ws}"]\nname = "ws"\nproject.note.hub = "default"\n`, { mode: 0o600 });
  await writeFile(join(bin, 'pf'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(join(custom, 'LANE.md'), lane);
  for (const step of ['write', 'check']) await writeFile(join(custom, 'steps', `${step}.md`), `${step} 的说明。\n`);

  let live: Live[] = [];
  const adapter = { available: async () => true, accessCapability: async () => ({ refusal: () => undefined }), catalog: async () => ({ models: [{ provider: 'fixture', id: 'one' }] }),
    async start({ id, env, dispatch, onEvent, onExit }: Parameters<Adapter['start']>[0]) {
      const session: Live = { id, env: { ...env, ...dispatch?.env } as Live['env'], prompts: [], seen: 0, closed: false, settle() { onEvent({ type: 'agent_settled' }); }, exit() { onExit(); } };
      const take = (text: string) => {
        session.prompts.push(text);
        onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
      };
      live.push(session);
      return {
        async prompt(text: string) { onEvent({ type: 'agent_start' }); take(text); }, async deliver(text: string) { take(text); },
        permissionsBusy: () => false, async abort() { session.settle(); }, close() { session.closed = true; setImmediate(() => onExit()); },
      };
    } } as unknown as Adapter;
  const boot = async () => {
    const services = stationServices({ state: join(root, 'state'), workspace: ws, publicByDefault: () => false, adapters: { pi: adapter, claude: adapter },
      workspaces: { of: (cwd: string) => cwd.startsWith(ws) ? ws : undefined, projects: async () => [], protectedPath: () => false, disabledAt: () => false, deletedAt: () => undefined } } as never, undefined, () => {});
    const launch = parseEngineArgs(['--config', config, '--data-dir', data, '--socket', sock, '--workflows-dir', builtins, '--machine-id', 'm', '--heartbeat-every', '0']);
    const engine = await createEngine(launch, { env: { PATH: `${bin}:${process.env.PATH}` }, home, cwd: root, log() {} }, services);
    await engine.start();
    return { services, engine };
  };
  let host = await boot();
  const close = async () => {
    await host.services.mailbox.close(0);
    await host.engine.shutdown('test');
    await Promise.all([...host.services.sessions.hosts.values()].map(session => session.close()));
  };
  later(t, () => close());
  const pf = async (from: Live | string | undefined, ...args: string[]) => {
    let stdout = '', stderr = '';
    const code = await run(args, { stdin: { readAll: () => Buffer.alloc(0) }, cwd: ws,
      stdout: { write: (text: string) => { stdout += text; return true; } }, stderr: { write: (text: string) => { stderr += text; return true; } },
      env: { PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), POLYFORGE_DATA_DIR: data, PF_DAEMON_SOCKET: sock,
        ...(typeof from === 'string' ? { PF_STATION_SESSION: from } : from?.env) } } as never);
    return { code, stdout, stderr };
  };
  const ok = async (from: Live | string | undefined, ...args: string[]) => {
    const { code, stdout, stderr } = await pf(from, ...args);
    assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
    return stdout;
  };
  const latest = (id: string) => live.findLast(session => session.id === id);
  const heard = (id: string) => live.filter(session => session.id === id).flatMap(({ prompts }) => prompts);
  return { root, ws, asked, pf, ok, latest, heard,
    get live() { return live; }, get services() { return host.services; }, get runs() { return host.services.runs(); },
    async session(name = '开它的会话') {
      const { id } = await host.services.sessions.start(owner, { cwd: ws, harness: 'pi' });
      await host.services.sessions.patch(owner, { id, name });
      return id;
    },
    async restart() {
      await close();
      live = [];
      host = await boot();
    },
    show: async (wi: string) => JSON.parse(await ok(undefined, '--json', 'workflow', 'status', wi)) as WorkflowRun,
    async turn(wi: string, kind: string, act: (it: Live) => Promise<unknown>) {
      let it!: Live;
      await eventually(() => {
        it = live.findLast(({ env }) => env.PF_BUTLER_WI === wi)!;
        assert.ok(it && it.prompts.length > it.seen, `waiting for ${kind}`);
      });
      const text = it.prompts[it.seen++]!;
      assert.match(text, new RegExp(`"kind":"${kind}"`));
      await act(it);
      it.settle();
      return text;
    },
    async step(wi: string, step: string) {
      let it!: Live;
      await eventually(() => {
        it = live.findLast(({ env, closed }) => env.PF_WI_ID === wi && env.PF_STEP === step && !closed)!;
        assert.ok(it?.prompts.length, `waiting for ${step}`);
      });
      return it;
    },
    async handoff(it: Live, status: string, body: string) {
      const file = join(root, 'body.md');
      await writeFile(file, body);
      return pf(it, 'step', 'handoff', '--status', status, '--body', `@${file}`);
    } };
}
type World = Awaited<ReturnType<typeof world>>;
const dispatch = (w: World, wi: string, step: string) => (it: Live) => w.ok(it, 'agent', 'start', '--role', 'step', wi, step, '--resume');
const decide = (w: World, wi: string, ...args: string[]) => async (it: Live) => {
  const { step, round } = await w.show(wi);
  return w.ok(it, 'run', 'decide', wi, ...args, '--expect', `${step ?? ''}@${round}`);
};
const address = (text: string, member: string) => new RegExp(`${member}[^\\n]*?(agent:[0-9a-f-]+@localhost)`).exec(text)![1]!;
const verdict = (word: string) => `---\nverdict: ${word}\n---\n看过了。`;

test('steps write and check side by side, letters wake whoever is not up yet, and the opener hears the end once', T, async t => {
  const w = await world(t), opener = await w.session();
  const said = await w.ok(opener, 'workflow', 'start', 'note', '--param', 'topic=发版', '--text', '写给新人看');
  assert.match(said, /^run_1（note）开跑了。\n目录：/);
  const wi = 'run_1', { dir } = await w.show(wi);
  const first = await w.turn(wi, 'run.opened', dispatch(w, wi, 'write'));
  for (const part of ['# 执行者手册', '写给新人看', '- topic：发版', '写好一页，审过才算完。', 'agent:']) assert.ok(first.includes(part), part);
  const write = await w.step(wi, 'write'), text = write.prompts[0]!;
  for (const part of ['# 步骤会话速查', 'write 的说明。', '执行者']) assert.ok(text.includes(part), part);
  assert.equal(write.env.PF_PARAM_TOPIC, '发版');

  await w.ok(write, 'msg', 'send', '--to', address(text, 'check'), '--text', '先看看开头');
  const check = await w.step(wi, 'check');
  const letterTo = async (it: Live, words: string) => {
    await eventually(() => assert.match(it.prompts.at(-1)!, new RegExp(words)));
    return /id=([^\s]+)/.exec(it.prompts.at(-1)!)![1]!;
  };
  const letter = await letterTo(check, '先看看开头');
  assert.equal(write.closed, false);
  assert.match((await w.handoff(check, 'done', verdict('可以'))).stderr, /还没轮到 check/);
  await w.ok(check, 'msg', 'reply', letter, '--text', '开头太长');
  await eventually(() => assert.match(write.prompts.at(-1)!, /开头太长/));

  await writeFile(join(dir, 'artifacts', 'note.md'), '一页。\n');
  assert.equal((await w.handoff(write, 'done', '写了。')).code, 0);
  await w.turn(wi, 'step.handed_off', dispatch(w, wi, 'check'));
  assert.equal((await w.step(wi, 'check')).id, check.id);
  assert.equal((await w.handoff(check, 'done', verdict('重写'))).code, 0);
  await w.turn(wi, 'step.handed_off', async it => { await decide(w, wi, '--rework', 'write', '--why', '开头太长')(it); await dispatch(w, wi, 'write')(it); });
  const again = await w.step(wi, 'write');
  assert.equal(again.id, write.id);

  await w.ok(again, 'msg', 'send', '--to', address(text, 'check'), '--text', '改好了，看一眼');
  const back = await w.step(wi, 'check');
  assert.equal(back.id, check.id);
  await w.ok(back, 'msg', 'reply', await letterTo(back, '改好了'), '--text', '行');
  back.settle();
  await eventually(() => assert.equal(back.closed, true));
  await w.restart();
  await w.turn(wi, 'run.recovered', dispatch(w, wi, 'write'));
  assert.equal((await w.handoff(await w.step(wi, 'write'), 'done', '改了。')).code, 0);
  await w.turn(wi, 'step.handed_off', dispatch(w, wi, 'check'));
  const last = await w.step(wi, 'check');
  assert.equal(last.id, check.id);
  assert.equal((await w.handoff(last, 'done', verdict('可以'))).code, 0);
  await w.turn(wi, 'step.handed_off', decide(w, wi, '--done', '--why', '写好了，审过'));
  await eventually(() => assert.equal(w.heard(opener).filter(prompt => prompt.includes('做完了：写好了，审过')).length, 1));
  assert.equal((await w.show(wi)).state, 'done');
  await w.restart();
  assert.equal(w.heard(opener).length, 0);
});

test('what it cannot decide waits in the run for the user, and goes to no session', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  const wi = 'run_1';
  await w.turn(wi, 'run.opened', dispatch(w, wi, 'write'));
  assert.equal((await w.handoff(await w.step(wi, 'write'), 'ask', '原话：写给谁看？')).code, 0);
  await w.turn(wi, 'step.handed_off', decide(w, wi, '--park', '--question', '读者是谁', '--why', '定不了'));
  const question = '读者是谁\n\n步骤 write 的原话：\n原话：写给谁看？', waiting = await w.show(wi);
  assert.deepEqual([waiting.state, waiting.question], ['waiting', question]);
  assert.ok((await w.pf(undefined, 'workflow', 'continue', wi)).stderr.includes(question));
  await w.restart();
  assert.deepEqual([(await w.show(wi)).question, w.live.length, w.services.mailbox.lettersIn('user:owner@localhost')], [question, 0, []]);
  await w.ok(undefined, 'workflow', 'continue', wi, '--text', '新人');
  assert.match(await w.turn(wi, 'run.resumed', dispatch(w, wi, 'write')), /正式答复 run_1 — answer:run_1:\d+\n新人/);
});

test('a session that takes a run over leaves its step running, and hears its end', T, async t => {
  const w = await world(t);
  await w.ok(undefined, 'workflow', 'start', 'note');
  const wi = 'run_1';
  await w.turn(wi, 'run.opened', dispatch(w, wi, 'write'));
  const before = await w.step(wi, 'write'), next = await w.session();
  assert.match(await w.ok(next, 'workflow', 'continue', wi), /在跑，现在是 write/);
  assert.equal(before.closed, false);
  assert.equal((await w.handoff(before, 'done', '写了。')).code, 0);
  await w.turn(wi, 'step.handed_off', dispatch(w, wi, 'write'));
  await w.restart();
  await w.turn(wi, 'run.recovered', dispatch(w, wi, 'write'));
  const after = await w.step(wi, 'write');
  assert.equal(after.id, before.id);
  await w.services.sessions.resume(owner, { id: next });
  assert.match(await w.ok(next, 'workflow', 'stop', wi), /run_1 停住了/);
  await eventually(() => assert.match(w.heard(next).at(-1)!, /source=system\]\nnote（run_1）停住了：用户停住/));
  await eventually(() => assert.equal(after.closed, true));
  await w.restart();
  assert.equal((await w.show(wi)).state, 'stopped');
  assert.equal(w.live.length, 0);
  await w.services.sessions.resume(owner, { id: next });
  await w.ok(next, 'workflow', 'continue', wi, '--text', '不写了');
  assert.match(await w.turn(wi, 'run.resumed', decide(w, wi, '--fail', '--why', '不写了')), /不写了/);
  await eventually(() => assert.match(w.heard(next).at(-1)!, /没做成：不写了/));
});

test('who may open a run, and what may be opened', T, async t => {
  const w = await world(t), opener = await w.session();
  for (const name of ['develop', 'epic', 'integrate', 'release']) {
    assert.match((await w.pf(opener, 'workflow', 'start', name)).stderr, new RegExp(`${name} 要有票才能跑：[\\s\\S]*pf submit`));
  }
  assert.equal(existsSync(join(w.ws, 'capsules', 'run_1')), false);
  assert.match((await w.pf(opener, 'workflow', 'start', 'develop')).stderr, /sync、publish、merge 是票的工具步骤[\s\S]*plan-/);

  await saveAgent(input => w.services.sessions.agents.change(owner, input), { name: '主编', prompt: '话要短。', callable: true });
  const child = await w.services.sessions.startFrom(owner, opener, { agent: '主编', text: '看一眼' });
  assert.match((await w.pf(child.id, 'workflow', 'start', 'note')).stderr, /派出来的/);
  await w.ok(opener, 'workflow', 'start', 'note');
  const wi = 'run_1';
  for (const words of [['run', 'stop', wi], ['run', 'decide', wi, '--fail', '--why', '不要了', '--expect', '@0'], ['agent', 'start', '--role', 'step', wi, 'write']]) {
    assert.match((await w.pf(child.id, ...words)).stderr, /派出来的/, words.join(' '));
  }
  await w.turn(wi, 'run.opened', async it => {
    assert.notEqual((await w.pf(it, 'workflow', 'start', 'note')).code, 0);
    assert.notEqual((await w.pf(it, 'agent', 'start', '--harness', 'pi', '--text', '看一眼')).code, 0);
    assert.match((await w.pf(it, 'run', 'merge', wi)).stderr, /这是票的动作/);
    await dispatch(w, wi, 'write')(it);
  });
  const step = await w.step(wi, 'write');
  assert.notEqual((await w.pf(step, 'workflow', 'start', 'note')).code, 0);

  await w.ok(undefined, 'workflow', 'start', 'note');
  await w.turn('run_2', 'run.opened', async it => {
    assert.match((await w.pf(it, 'run', 'stop', wi)).stderr, /not the run it decides/);
    await dispatch(w, 'run_2', 'write')(it);
  });
  const other = await w.step('run_2', 'write');
  for (const to of [w.runs.guard.members('run_2').agents.write, other.id]) {
    assert.notEqual((await w.pf(step, 'msg', 'send', '--to', `agent:${to}@localhost`, '--text', '别的运行')).code, 0, to);
  }
});

test('a run and the third ticket of a project of the same name are each found by their own commands', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  await w.turn('run_1', 'run.opened', async () => {});
  w.asked.length = 0;
  assert.match(await w.ok(opener, 'run', 'show', 'run_1'), /"wi":"run_1"/);
  await w.ok(opener, 'run', 'stop', 'run_1');
  assert.deepEqual(w.asked.filter(url => url.includes('work-items')), []);
  assert.notEqual((await w.pf(opener, 'run', 'show', 'note#3')).code, 0);
  assert.ok(w.asked.some(url => decodeURIComponent(url).includes('note#3')), w.asked.join('\n'));
  assert.notEqual((await w.pf(opener, 'workflow', 'status', 'note#3')).code, 0);
});

test('a letter to the one that runs a stopped run waits until it goes on', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  const wi = 'run_1';
  await w.turn(wi, 'run.opened', async () => {});
  const executor = w.runs.guard.members(wi).butler, own = w.runs.rows.get(wi)!.view().sessionId!;
  await w.ok(opener, 'workflow', 'stop', wi);
  await w.restart();
  await w.services.sessions.resume(owner, { id: opener });
  await w.ok(opener, 'msg', 'send', '--to', `agent:${executor}@localhost`, '--text', '停着时的信');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(w.latest(own), undefined);
  await w.ok(opener, 'workflow', 'continue', wi);
  await eventually(() => assert.equal(w.heard(own).filter(prompt => prompt.includes('停着时的信')).length, 1));
});

for (const [when, restarts] of [['', false], [' after a restart', true]] as const) {
  test(`the answer is heard before the letters that waited${when}`, T, async t => {
    const w = await world(t), opener = await w.session(), wi = 'run_1';
    await w.ok(opener, 'workflow', 'start', 'note');
    await w.turn(wi, 'run.opened', decide(w, wi, '--park', '--question', '写给谁看？', '--why', '不知道'));
    const executor = w.runs.guard.members(wi).butler, own = w.runs.rows.get(wi)!.view().sessionId!;
    const letters = () => w.heard(own).filter(prompt => prompt.includes('积压的信')).length;
    await w.ok(opener, 'workflow', 'stop', wi);
    await w.ok(opener, 'msg', 'send', '--to', `agent:${executor}@localhost`, '--text', '积压的信');
    await w.ok(opener, 'workflow', 'continue', wi, '--text', '写给新人');
    if (restarts) await w.restart();
    const text = await w.turn(wi, restarts ? 'run.recovered' : 'run.resumed', async it => {
      assert.equal(letters(), 0);
      await dispatch(w, wi, 'write')(it);
    });
    assert.match(text, /# 正式答复[^\n]*\n写给新人/);
    await eventually(() => assert.equal(letters(), 1));
  });
}

test('a run stopped while its executor waits to be started again keeps the letters for it', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  const wi = 'run_1';
  await w.turn(wi, 'run.opened', async () => {});
  const executor = w.runs.guard.members(wi).butler, own = w.runs.rows.get(wi)!.view().sessionId!;
  w.latest(own)!.exit();
  await eventually(() => assert.equal(w.runs.rows.get(wi)!.view().state, 'restarting'));
  await w.ok(opener, 'workflow', 'stop', wi);
  await w.ok(opener, 'msg', 'send', '--to', `agent:${executor}@localhost`, '--text', '等重试时的信');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.deepEqual(w.services.mailbox.pending().map(({ message }) => message.text), ['等重试时的信']);
  await w.ok(opener, 'workflow', 'continue', wi);
  await eventually(() => assert.equal(w.heard(own).filter(prompt => prompt.includes('等重试时的信')).length, 1));
});

test('the end of a run reaches its opener once, whoever took over from it', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  await w.turn('run_1', 'run.opened', async () => {});
  const told = async (end: string) => {
    await eventually(() => assert.ok(w.heard(opener).some(prompt => prompt.includes(end)), end));
    w.latest(opener)!.settle();
  };
  await w.ok(opener, 'workflow', 'stop', 'run_1');
  await told('run_1）停住了');
  await w.ok(opener, 'workflow', 'start', 'note');
  await w.turn('run_2', 'run.opened', decide(w, 'run_2', '--fail', '--why', '不写了'));
  await told('run_2）没做成');
  const { sessions } = w.services, old = sessions.store.sessions.get(opener)!;
  const { sessionId: heir } = await sessions.command(owner, { session: old, input: { type: 'handover', text: '接着做' }, images: [], verify() {}, admitWrite() {} }) as { sessionId: string };
  await w.restart();
  const next = await w.session('接手的');
  await w.ok(next, 'workflow', 'continue', 'run_1');
  await w.turn('run_1', 'run.resumed', async () => {});
  assert.deepEqual([w.heard(next), w.services.mailbox.lettersIn(`session:${heir}`).filter(({ source }) => source === 'system').map(({ id }) => id)], [[], []]);
});
