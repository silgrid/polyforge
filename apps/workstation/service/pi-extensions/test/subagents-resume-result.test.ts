// carries: apps/workstation/service/pi-extensions/subagents/{runtime,index,limit,records,resume,result}.ts apps/workstation/service/pi-extensions/test/fixtures/fake-pi-rpc.mjs
// SA2 of Pi subagent v2: Agent{resume}, get_subagent_result and the per-session subagent limit, with a fake `pi` and the
// fake Pi RPC peer (fixtures/fake-pi-rpc.mjs, its `sa2:` scripts) behind the real guard. No Pi needed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { PiContext, ToolResult } from '../common.ts';
import { registerSubagents } from '../subagents/index.ts';
import { SUBAGENT_LIMIT, readSubagentSettings } from '../subagents/settings.ts';
import { summarizeTranscript } from '../subagents/records.ts';
import { RESULT_WAIT_DEFAULT_SECONDS, parseResultParams } from '../subagents/result.ts';
import { SUBAGENT_ENTRY_TYPE, SUBAGENT_NOTIFICATION_TYPE, parseAgentParams } from '../subagents/runtime.ts';
import { fakePi, pollUntil } from './helpers.ts';

type Context = { after(fn: () => unknown): void };
const fakeChild = fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs', import.meta.url));

async function setup(t: Context, root?: string) {
  root ??= await mkdtemp(join(tmpdir(), 'pf-subagents-sa2-'));
  const fake = fakePi();
  const agents = registerSubagents(fake.pi, {
    root, invocation: { command: process.execPath, args: [fakeChild] }, graceMs: 2_000, wakePollMs: 10, hostEnv: {},
  })!;
  const ctx = fake.ctx('session-1', root);
  t.after(async () => {
    await fake.emit('session_shutdown', ctx);
    await agents.settled();
    await rm(root, { recursive: true, force: true });
  });
  await fake.emit('session_start', ctx);
  let calls = 0;
  const call = (params: Record<string, unknown>, at: PiContext = ctx, signal?: AbortSignal) =>
    fake.tools.get('Agent')!.execute(`tool-${++calls}`, params, signal, undefined, at);
  const result = (params: Record<string, unknown>, signal?: AbortSignal, at: PiContext = ctx) =>
    fake.tools.get('get_subagent_result')!.execute(`result-${++calls}`, params, signal, undefined, at);
  return { root, fake, agents, ctx, call, result };
}

const textOf = (result: ToolResult) => result.content.map(part => part.text).join('\n');
const detailsOf = (result: ToolResult) => result.details as any;
const notifications = (fake: ReturnType<typeof fakePi>) => fake.messages.filter(item => item.message.customType === SUBAGENT_NOTIFICATION_TYPE);

test('Agent{resume} continues an ended agent: same id, same session file, the new prompt after its whole history', async t => {
  const { root, call, fake } = await setup(t);
  const first = await call({ description: 'first', prompt: 'sa2:history one', subagent_type: 'explore' });
  assert.equal(textOf(first), 'history=["sa2:history one"]');
  const { agentId, sessionFile } = detailsOf(first);
  // A foreground run writes its record too (SA1), which is what a resume reads.
  const record = JSON.parse(readFileSync(join(root, 'subagents', 'session-1', agentId, 'agent.json'), 'utf8'));
  assert.equal(record.background, false);

  const again = await call({ description: 'second', prompt: 'sa2:history two', resume: agentId });
  assert.equal(textOf(again), 'history=["sa2:history one","sa2:history two"]');
  assert.equal(detailsOf(again).agentId, agentId);
  assert.equal(detailsOf(again).sessionFile, sessionFile);
  assert.equal(detailsOf(again).subagentType, 'explore');
  assert.deepEqual(readdirSync(join(root, 'subagents', 'session-1', agentId)).filter(name => name.endsWith(`_${agentId}.jsonl`)), [sessionFile.split('/').pop()]);
  const argv = JSON.parse(readFileSync(join(root, 'subagents', 'session-1', agentId, 'argv.json'), 'utf8')) as string[];
  assert.equal(argv[argv.indexOf('--session-id') + 1], agentId);
  // The explore profile's tools, and the parent's current model (the fake context's).
  assert.equal(argv[argv.indexOf('--tools') + 1], 'read,grep,find,ls,bash');
  assert.equal(argv[argv.indexOf('--model') + 1], 'fixture/station-fixture');

  // In the background: the entries of the same agent id go running → completed again, under the new call.
  const bg = await call({ description: 'third', prompt: 'sa2:history three', resume: agentId, run_in_background: true });
  assert.equal(detailsOf(bg).agentId, agentId);
  await pollUntil(() => notifications(fake).length === 1, 'the resumed agent\'s notification');
  assert.match(notifications(fake)[0].message.content, /history=\["sa2:history one","sa2:history two","sa2:history three"\]/);
  const entries = fake.entriesOf(SUBAGENT_ENTRY_TYPE).filter(entry => entry.agentId === agentId && entry.background);
  assert.deepEqual(entries.map(entry => [entry.status, entry.description]), [['running', 'third'], ['completed', 'third']]);
});

test('Agent{resume} refuses unknown, malformed, foreign, unrecorded and running ids, and a changed subagent_type', async t => {
  const { root, fake, call, agents } = await setup(t);
  await assert.rejects(call({ description: 'd', prompt: 'p', resume: randomUUID() }), /no agent [0-9a-f-]+ was started in this session/);
  await assert.rejects(call({ description: 'd', prompt: 'p', resume: '../x' }), /resume must be the id of an agent this session started/);
  await assert.rejects(call({ description: 'd', prompt: 'p', resume: 7 }), /resume must be the id/);
  // Another session's agent.
  const other = await call({ description: 'other', prompt: 'ok' }, fake.ctx('session-2', root));
  await assert.rejects(call({ description: 'd', prompt: 'p', resume: detailsOf(other).agentId }), /belongs to another session/);
  // A v1 foreground agent: its directory and session file, no record.
  const v1 = randomUUID();
  mkdirSync(join(root, 'subagents', 'session-1', v1), { recursive: true });
  await assert.rejects(call({ description: 'd', prompt: 'p', resume: v1 }), /has no record/);
  // Still running in this process.
  const running = await call({ description: 'long', prompt: 'sa2:wait 1500', run_in_background: true });
  const id = detailsOf(running).agentId;
  await assert.rejects(call({ description: 'd', prompt: 'p', resume: id }), /is still running; steer it with steer_subagent/);
  await agents.settled();
  await assert.rejects(call({ description: 'd', prompt: 'p', resume: id, subagent_type: 'explore' }), /ran as general-purpose; omit subagent_type/);
  // Running in another live Pi process on this session (its guard is alive: this test process stands in for it).
  const elsewhere = randomUUID();
  const dir = join(root, 'subagents', 'session-1', elsewhere);
  mkdirSync(dir, { recursive: true });
  const stat = readFileSync('/proc/self/stat', 'utf8');
  const start = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
  writeFileSync(join(dir, 'agent.json'), JSON.stringify({ agentId: elsewhere, sessionId: 'session-1', toolCallId: 't', description: 'x',
    subagentType: 'general-purpose', background: true, status: 'running', startedAt: 1, endedAt: null, sessionFile: null,
    childPid: process.pid, childStart: start, error: null }));
  await assert.rejects(call({ description: 'd', prompt: 'p', resume: elsewhere }), /still running in another Pi process/);
  // An interrupted one (its guard is gone) can be resumed.
  writeFileSync(join(dir, 'agent.json'), JSON.stringify({ agentId: elsewhere, sessionId: 'session-1', toolCallId: 't', description: 'x',
    subagentType: 'general-purpose', background: true, status: 'running', startedAt: 1, endedAt: null, sessionFile: null,
    childPid: 999_999_999, childStart: 1, error: null }));
  assert.equal(textOf(await call({ description: 'd', prompt: 'sa2:history after', resume: elsewhere })), 'history=["sa2:history after"]');
});

test('get_subagent_result: progress while running, the result with wait, no second announcement, a bounded wait', async t => {
  const { call, result, fake, agents } = await setup(t);
  const started = await call({ description: 'slow work', prompt: 'sa2:wait 1600', run_in_background: true });
  const agentId = detailsOf(started).agentId;
  const now = await result({ agent_id: agentId });
  assert.equal(detailsOf(now).status, 'running');
  assert.match(textOf(now), new RegExp(`^Agent ${agentId} \\(general-purpose, background\\) running: slow work`));
  assert.match(textOf(now), /running for \d+\.\ds/);
  // The parent is busy while it waits in this tool (Pi's isIdle() is false during a tool call): the wake waits too.
  fake.idle = false;
  // A bounded wait that runs out: still running, said so, no error.
  const short = await result({ agent_id: agentId, wait: true, timeout_seconds: 1 });
  assert.equal(detailsOf(short).status, 'running');
  assert.match(textOf(short), /Still running after waiting 1\.\ds; call get_subagent_result again \(with wait\)/);
  const done = await result({ agent_id: agentId, wait: true });
  fake.idle = true;
  assert.equal(detailsOf(done).status, 'completed');
  assert.match(textOf(done), /Result:\nwaited 1600/);
  assert.match(textOf(done), /transcript: .*\.jsonl — 1 user \/ 1 assistant messages, 0 tool calls/);
  // The model has the result: the completion notification is dropped.
  await agents.settled();
  assert.equal(notifications(fake).length, 0);

  // Without a get_subagent_result, the notification comes as before.
  const other = await call({ description: 'quick', prompt: 'ok', run_in_background: true });
  await agents.settled();
  assert.equal(notifications(fake).length, 1);
  // Asked afterwards, it is still answered (from memory).
  assert.match(textOf(await result({ agent_id: detailsOf(other).agentId })), /completed: quick[\s\S]*Result:\nchild result for ok/);
});

test('get_subagent_result: a stopped wait leaves the agent running; a failed agent reports its error', async t => {
  const { call, result, agents } = await setup(t);
  const started = await call({ description: 'long', prompt: 'sa2:wait 600', run_in_background: true });
  const controller = new AbortController();
  const waiting = result({ agent_id: detailsOf(started).agentId, wait: true }, controller.signal);
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(waiting, /the wait was stopped; agent .* goes on/);
  const after = await result({ agent_id: detailsOf(started).agentId, wait: true });
  assert.equal(detailsOf(after).status, 'completed');
  const failed = await call({ description: 'broken', prompt: 'error', run_in_background: true });
  await agents.settled();
  const answer = await result({ agent_id: detailsOf(failed).agentId });
  assert.equal(detailsOf(answer).status, 'failed');
  assert.match(textOf(answer), /Error: model exploded/);
});

test('get_subagent_result after a restart reads the record and the transcript; unknown and foreign ids are refused', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-subagents-sa2-'));
  const first = await setup(t, root);
  const done = await first.call({ description: 'remembered', prompt: 'sa2:history kept', run_in_background: true });
  const agentId = detailsOf(done).agentId;
  await first.agents.settled();
  await first.fake.emit('session_shutdown', first.ctx);
  // A new Pi process on the same session.
  const second = await setup(t, root);
  const answer = await second.result({ agent_id: agentId });
  assert.equal(detailsOf(answer).status, 'completed');
  assert.match(textOf(answer), /\(general-purpose, background\) completed: remembered/);
  assert.match(textOf(answer), /— 1 user \/ 1 assistant messages, 0 tool calls/);
  assert.match(textOf(answer), /Result:\nhistory=\["sa2:history kept"\]/);
  await assert.rejects(second.result({ agent_id: randomUUID() }), /no agent .* was started in this session/);
  await assert.rejects(second.result({ agent_id: agentId }, undefined, second.fake.ctx('session-2', root)), /belongs to another session/);
  await assert.rejects(second.result({ agent_id: '../etc' }), /agent_id must be the id/);
});

test('the subagent limit counts every run of the session, is read on each call, and parallel calls cannot pass it', async t => {
  const { root, call, agents, fake } = await setup(t);
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { limit: 2 } }));
  await call({ description: 'one', prompt: 'sa2:wait 1500', run_in_background: true });
  // A foreground run counts too.
  const foreground = call({ description: 'two', prompt: 'sa2:wait 1500' });
  await assert.rejects(call({ description: 'three', prompt: 'ok', run_in_background: true }),
    /This session already runs 2 subagents \(limit 2, set in Polyforge's Harness settings\)/);
  // Another session has its own count.
  await call({ description: 'elsewhere', prompt: 'ok' }, fake.ctx('session-2', root));
  // A changed setting applies to the next call.
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { limit: 3 } }));
  await call({ description: 'three', prompt: 'sa2:wait 1500', run_in_background: true });
  await assert.rejects(call({ description: 'four', prompt: 'ok' }), /limit 3/);
  await foreground;
  await agents.settled();
  // Parallel calls: exactly as many start as the limit allows.
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { limit: 1 } }));
  const outcomes = await Promise.allSettled([1, 2, 3].map(index => call({ description: `p${index}`, prompt: 'sa2:wait 300', run_in_background: true })));
  assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), ['fulfilled', 'rejected', 'rejected']);
  await agents.settled();
});

test('the published settings file: each missing, unreadable or invalid field has its default', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pf-subagents-settings-'));
  const defaults = { enabled: true, limit: 20, model: null };
  try {
    assert.deepEqual(readSubagentSettings(root), defaults);
    for (const [subagents, expected] of [
      [{ limit: 5 }, { ...defaults, limit: 5 }], [{ limit: 32 }, { ...defaults, limit: 32 }], [{ limit: 33 }, defaults],
      [{ limit: 0 }, defaults], [{ limit: '5' }, defaults], [{ limit: 2.5 }, defaults],
      [{ enabled: false }, { ...defaults, enabled: false }], [{ enabled: 'no' }, defaults],
      // An older release's `tier` field is not read (polyforge#316).
      [{ model: { model: 'fixture/swift', thinking: 'high', tier: 'cheap' } }, { ...defaults, model: { model: 'fixture/swift', thinking: 'high' } }],
      [{ model: { model: 'swift', thinking: 'HIGH!' } }, { ...defaults, model: { model: 'swift' } }],
      [{ model: { model: '--evil' } }, defaults], [{ model: { model: 'a b' } }, defaults], [{ model: 'fixture/swift' }, defaults],
      // SA3: the host default chain for the custom types that name it; null (no usable Pi model) is kept, a bad one
      // dropped; an older release's per-tier map is not read (polyforge#316).
      [{ default: { model: 'fixture/swift', thinking: 'low' } }, { ...defaults, default: { model: 'fixture/swift', thinking: 'low' } }],
      [{ default: null }, { ...defaults, default: null }], [{ default: { model: '--x' } }, defaults], [{ default: 'fixture/swift' }, defaults],
      [{ tiers: { cheap: { model: 'fixture/swift' } } }, defaults],
    ] as const) {
      writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents }));
      assert.deepEqual(readSubagentSettings(root), expected, JSON.stringify(subagents));
    }
    for (const bytes of ['not json', 'null', '{"subagents":[]}', '{"subagentLimit":3}']) {
      writeFileSync(join(root, 'settings.json'), bytes);
      assert.deepEqual(readSubagentSettings(root), defaults, bytes);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  assert.deepEqual(SUBAGENT_LIMIT, { min: 1, max: 32, default: 20 });
});

test('turned off, Agent calls are refused; a published default-chain model replaces the parent\'s model and thinking, resume included', async t => {
  const { root, call } = await setup(t);
  const argvOf = (agentId: string) => JSON.parse(readFileSync(join(root, 'subagents', 'session-1', agentId, 'argv.json'), 'utf8')) as string[];
  const flag = (argv: string[], name: string) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { enabled: false } }));
  await assert.rejects(call({ description: 'd', prompt: 'ok' }), /Subagents are turned off in Polyforge's Harness settings/);
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { model: { model: 'tiered/model-a', thinking: 'high' } } }));
  const tiered = detailsOf(await call({ description: 'd', prompt: 'ok' })).agentId;
  assert.deepEqual([flag(argvOf(tiered), '--model'), flag(argvOf(tiered), '--thinking')], ['tiered/model-a', 'high']);
  // A chain candidate without an effort: no --thinking (the model's own default), not the parent's level.
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { model: { model: 'tiered/model-b' } } }));
  await call({ description: 'd', prompt: 'ok', resume: tiered });
  assert.deepEqual([flag(argvOf(tiered), '--model'), flag(argvOf(tiered), '--thinking')], ['tiered/model-b', undefined]);
  // Back to the parent's model and thinking level.
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { model: null } }));
  const parent = detailsOf(await call({ description: 'd', prompt: 'ok' })).agentId;
  assert.deepEqual([flag(argvOf(parent), '--model'), flag(argvOf(parent), '--thinking')], ['fixture/station-fixture', 'off']);
});

test('parameters: resume and get_subagent_result are checked', () => {
  assert.deepEqual(parseAgentParams({ description: 'd', prompt: 'p', resume: ' abc ' }), { description: 'd', prompt: 'p', resume: 'abc' });
  assert.throws(() => parseAgentParams({ description: 'd', prompt: 'p', resume: '' }), /resume must be/);
  assert.deepEqual(parseResultParams({ agent_id: 'a' }), { agentId: 'a', wait: false, timeoutMs: RESULT_WAIT_DEFAULT_SECONDS * 1000 });
  assert.deepEqual(parseResultParams({ agent_id: 'a', wait: true, timeout_seconds: 3600 }), { agentId: 'a', wait: true, timeoutMs: 3_600_000 });
  for (const params of [{}, { agent_id: '' }, { agent_id: 'a/b' }, { agent_id: 'a', wait: 'yes' }, { agent_id: 'a', timeout_seconds: 0 },
    { agent_id: 'a', timeout_seconds: 3601 }, { agent_id: 'a', timeout_seconds: 1.5 }]) {
    assert.throws(() => parseResultParams(params), Error, JSON.stringify(params));
  }
});

test('the extension registers get_subagent_result and Agent\'s resume with their schemas', async t => {
  const { fake } = await setup(t);
  const schema = fake.tools.get('get_subagent_result')!.parameters as any;
  assert.deepEqual(schema.required, ['agent_id']);
  assert.deepEqual(Object.keys(schema.properties), ['agent_id', 'wait', 'timeout_seconds']);
  assert.equal(schema.properties.timeout_seconds.maximum, 3600);
  const agent = fake.tools.get('Agent')!;
  assert.equal((agent.parameters as any).properties.resume.type, 'string');
  assert.doesNotMatch(agent.description, /at most 4/);
});

test('a transcript summary counts messages and tool calls, and reads only the end of a large file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pf-subagents-summary-'));
  try {
    const file = join(root, 's.jsonl');
    const lines = [{ type: 'session', version: 3, id: 's' },
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'task' }] } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash', id: '1', arguments: {} }] } },
      { type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: 'x'.repeat(5000) }] } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] } }];
    writeFileSync(file, `${lines.map(line => JSON.stringify(line)).join('\n')}\nnot json\n`);
    assert.deepEqual(summarizeTranscript(file), { user: 1, assistant: 2, toolCalls: 1, recentTools: ['bash'], lastText: 'final answer',
      partial: false, bytes: readFileSync(file).length });
    const tail = summarizeTranscript(file, 200)!;
    assert.equal(tail.partial, true);
    assert.equal(tail.lastText, 'final answer');
    assert.equal(tail.user, 0);
    assert.equal(summarizeTranscript(join(root, 'missing.jsonl')), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
