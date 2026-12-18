import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDraftService, initializeWorkspace, LaneError, type DraftChatPort, type DraftScope, type LaneFiles } from '../index.ts';
async function temp(t: { after(fn: () => unknown): void }, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function laneFiles(name: string): LaneFiles {
  const steps = [{ id: 'work', run: 'session', brief: 'steps/work.md' }];
  return {
    'LANE.md': `---\nformat: 1\nlane: ${name}\nsummary: lane ${name}\nsteps: ${JSON.stringify(steps)}\n---\nwork ${name}\n`,
    'steps/work.md': `do ${name}\n`,
  };
}
async function setup(t: { after(fn: () => unknown): void }) {
  const factory = await temp(t, 'chat-factory-');
  for (const [path, body] of Object.entries(laneFiles('alpha'))) {
    await mkdir(join(factory, 'alpha', path, '..'), { recursive: true });
    await writeFile(join(factory, 'alpha', path), body);
  }
  const workspace = await temp(t, 'chat-workspace-');
  await initializeWorkspace(factory, workspace);
  const stateDir = await temp(t, 'chat-state-');
  const scope: DraftScope = { workspace, project: 'p1', profile: 'default' };
  return { factory, workspace, stateDir, scope };
}
function validCandidate(name = 'ai-lane') {
  return {
    name, summary: 'ai summary',
    header: { format: 1, lane: name, summary: 'ai summary', steps: [{ id: 'work', run: 'session', brief: 'steps/work.md' }] },
    body: 'ai body\n', files: { 'steps/work.md': 'ai step\n' },
  };
}
type AskCall = Parameters<DraftChatPort['ask']>[0];
type Reply = { text: string; candidate: string } | ((call: AskCall) => Promise<{ text: string; candidate: string }> | { text: string; candidate: string });
function fakeChat(options: { replies?: Reply[]; chain?: string[] } = {}) {
  const calls: AskCall[] = [];
  const replies = [...(options.replies ?? [])];
  const state = { chain: options.chain ?? ['model-a', 'model-b'] };
  const port: DraftChatPort = {
    async modelChain() { return state.chain; },
    async ask(input) {
      calls.push(input);
      const next = replies.shift();
      if (!next) return { text: '{"reply":"ok","draft":null}', candidate: state.chain[0] ?? '' };
      return typeof next === 'function' ? await next(input) : next;
    },
  };
  return { port, calls, state };
}
const isLaneError = (code: string) => (err: unknown) => err instanceof LaneError && err.code === code;
const isCanceled = (err: unknown) => err instanceof LaneError && (err.code === 'lane-not-found' || err.code === 'lane-unavailable');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const abortableReply = async (call: AskCall) => {
  await new Promise<never>((_, reject) => {
    if (call.signal.aborted) reject(new Error('aborted'));
    call.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  return { text: '{}', candidate: '' };
};
test('chat requires a model chain, keeps draft unchanged on unavailable, and passes chain order', async t => {
  const { factory, stateDir, scope } = await setup(t);
  const noChat = createDraftService({ stateDir, factory, version: 1 });
  const draft = await noChat.open(scope, { kind: 'new', name: 'talk', summary: 'talk' });
  const seeded = await noChat.update(scope, draft.id, { ifRevision: 1, input: 'hello' });
  await assert.rejects(noChat.chat(scope, draft.id, { ifRevision: seeded.revision, message: 'hello' }, new AbortController().signal), isLaneError('lane-unavailable'));
  const afterFail = await noChat.read(scope, draft.id);
  assert.deepEqual([afterFail.revision, afterFail.input, afterFail.conversation.length], [seeded.revision, 'hello', 0]);
  const fake = fakeChat({ chain: [] });
  const service = createDraftService({ stateDir, factory, version: 1, chat: fake.port });
  await assert.rejects(service.chat(scope, draft.id, { ifRevision: afterFail.revision, message: 'again' }, new AbortController().signal), isLaneError('lane-unavailable'));
  assert.equal(fake.calls.length, 0);
  const kept = await service.read(scope, draft.id);
  assert.deepEqual([kept.revision, kept.input, kept.conversation.length], [seeded.revision, 'hello', 0]);
});
test('multi-turn plain replies never modify draft content and prompt contains draft/history but not locations', async t => {
  const { factory, workspace, stateDir, scope } = await setup(t);
  const fake = fakeChat({
    chain: ['first-model', 'second-model'],
    replies: [
      { text: '{"reply":"plain reply","draft":null}', candidate: 'first-model' },
      { text: '```json\n{"reply":"second","draft":null}\n```', candidate: 'second-model' },
    ],
  });
  const service = createDraftService({ stateDir, factory, version: 1, chat: fake.port });
  const draft = await service.open(scope, { kind: 'new', name: 'base-draft', summary: 'base' });
  const v2 = await service.update(scope, draft.id, { ifRevision: 1, body: 'manual body', input: 'first question' });
  const first = await service.chat(scope, draft.id, { ifRevision: v2.revision, message: 'first question' }, new AbortController().signal);
  assert.deepEqual([first.name, first.summary, first.body, first.input], ['base-draft', 'base', 'manual body', '']);
  assert.deepEqual(first.header, v2.header);
  assert.deepEqual(first.files, v2.files);
  assert.equal(first.conversation.length, 2);
  assert.equal(first.conversation[1]!.role, 'assistant');
  assert.equal('proposal' in first.conversation[1]! && first.conversation[1]!.proposal, false);
  assert.deepEqual(fake.calls[0]!.candidates, ['first-model', 'second-model']);
  assert.ok(fake.calls[0]!.prompt.includes('manual body'));
  assert.ok(fake.calls[0]!.prompt.includes('first question'));
  assert.equal(fake.calls[0]!.prompt.includes(workspace), false);
  assert.equal(fake.calls[0]!.prompt.includes(stateDir), false);
  assert.equal(fake.calls[0]!.prompt.includes(draft.id), false);
  const second = await service.chat(scope, draft.id, { ifRevision: first.revision, message: 'second question' }, new AbortController().signal);
  assert.equal(second.conversation.length, 4);
  assert.equal(second.body, 'manual body');
  assert.ok(fake.calls[1]!.prompt.includes('plain reply'));
  assert.ok(fake.calls[1]!.prompt.includes('second question'));
});
test('invalid model output appends user+error and clears sent input without changing content', async t => {
  const { factory, stateDir, scope } = await setup(t);
  const base = validCandidate();
  const invalidOutputs = [
    'not json at all',
    JSON.stringify({ reply: 'hi', draft: null, extra: true }),
    JSON.stringify({ reply: 'hi', draft: { ...base, workspace: '/tmp/x' } }),
    JSON.stringify({ reply: 'hi', draft: { ...base, header: { ...base.header, lane: 'wrong' } } }),
    JSON.stringify({ reply: 'hi', draft: { ...base, files: { '../x.md': 'x' } } }),
    JSON.stringify({ reply: 'hi', draft: { ...base, files: {} } }),
    JSON.stringify({ reply: 'hi', draft: { ...base, header: { ...base.header, steps: [] } } }),
  ];
  const fake = fakeChat({ replies: [...invalidOutputs.map(text => ({ text, candidate: 'model-a' })), { text: '{"reply":"recovered","draft":null}', candidate: 'model-a' }] });
  const service = createDraftService({ stateDir, factory, version: 1, chat: fake.port });
  const draft = await service.open(scope, { kind: 'new', name: 'bad-ai', summary: 's' });
  let current = await service.update(scope, draft.id, { ifRevision: 1, body: 'keep me', input: 'question 0' });
  for (let i = 0; i < invalidOutputs.length; i++) {
    current = await service.chat(scope, draft.id, { ifRevision: current.revision, message: `question ${i}` }, new AbortController().signal);
    assert.equal(current.body, 'keep me');
    assert.equal(current.files['steps/work.md'], undefined);
    assert.equal(current.input, '');
    assert.deepEqual([current.conversation.length, current.conversation[current.conversation.length - 2]!.role, current.conversation[current.conversation.length - 2]!.text, current.conversation[current.conversation.length - 1]!.role],
      [(i + 1) * 2, 'user', `question ${i}`, 'error']);
    assert.equal(current.conversation.some(m => m.role === 'assistant'), false);
  }
  const retried = await service.chat(scope, draft.id, { ifRevision: current.revision, retryLast: true }, new AbortController().signal);
  assert.equal(retried.conversation.filter(m => m.role === 'user').length, invalidOutputs.length);
  assert.equal(retried.conversation[retried.conversation.length - 1]!.text, 'recovered');
});
test('valid proposal is stored without applying, then apply succeeds and stale proposals are rejected', async t => {
  const { factory, stateDir, scope } = await setup(t);
  const fake = fakeChat({
    replies: [
      { text: '```json\n' + JSON.stringify({ reply: 'suggested', draft: validCandidate('ai-lane') }) + '\n```', candidate: 'model-a' },
      { text: '{"reply":"plain follow-up","draft":null}', candidate: 'model-a' },
      { text: JSON.stringify({ reply: 'second', draft: validCandidate('ai-lane-2') }), candidate: 'model-a' },
    ],
  });
  const service = createDraftService({ stateDir, factory, version: 1, chat: fake.port });
  const draft = await service.open(scope, { kind: 'new', name: 'base', summary: 'base' });
  const seeded = await service.update(scope, draft.id, { ifRevision: 1, body: 'original' });
  const chatted = await service.chat(scope, draft.id, { ifRevision: seeded.revision, message: 'suggest' }, new AbortController().signal);
  assert.deepEqual([chatted.body, chatted.name], ['original', 'base']);
  const assistant = chatted.conversation[chatted.conversation.length - 1]!;
  assert.ok(assistant.role === 'assistant' && assistant.proposal);
  const proposal = assistant.proposal!;
  assert.match(proposal.id, /^pr_[0-9a-f]{16}$/);
  assert.equal(proposal.baseRevision, seeded.revision);
  assert.deepEqual([proposal.name, proposal.header.lane, proposal.files['steps/work.md']], ['ai-lane', 'ai-lane', 'ai step\n']);
  const withInput = await service.update(scope, draft.id, { ifRevision: chatted.revision, input: 'unsent note' });
  const plain = await service.chat(scope, draft.id, { ifRevision: withInput.revision, message: 'just talking' }, new AbortController().signal);
  const applied = await service.apply(scope, draft.id, { ifRevision: plain.revision, proposalId: proposal.id });
  assert.deepEqual([applied.name, applied.summary, applied.header.lane, applied.body, applied.revision, applied.conversation.length],
    ['ai-lane', 'ai summary', 'ai-lane', 'ai body\n', plain.revision + 1, plain.conversation.length]);
  assert.deepEqual([applied.baseline?.body, applied.previous?.name, applied.previous?.body], ['', 'base', 'original']);
  await assert.rejects(service.apply(scope, draft.id, { ifRevision: applied.revision, proposalId: proposal.id }), isLaneError('lane-stale'));
  const second = await service.chat(scope, draft.id, { ifRevision: applied.revision, message: 'again' }, new AbortController().signal);
  const secondAssistant = second.conversation[second.conversation.length - 1]!;
  assert.ok(secondAssistant.role === 'assistant' && secondAssistant.proposal);
  const secondProposal = secondAssistant.proposal!;
  await assert.rejects(service.apply(scope, draft.id, { ifRevision: applied.revision, proposalId: secondProposal.id }), isLaneError('lane-conflict'));
  const manual = await service.update(scope, draft.id, { ifRevision: second.revision, body: 'manual newer' });
  await assert.rejects(service.apply(scope, draft.id, { ifRevision: manual.revision, proposalId: secondProposal.id }), isLaneError('lane-stale'));
  assert.equal((await service.read(scope, draft.id)).body, 'manual newer');
  await assert.rejects(service.apply(scope, draft.id, { ifRevision: manual.revision, proposalId: 'pr_0000000000000000' }), isLaneError('lane-stale'));
});
test('AI candidate summary and header summary are normalized consistently through apply and save', async t => {
  const { factory, stateDir, scope } = await setup(t);
  const base = validCandidate('sum-lane');
  const candidate = { ...base, summary: 'confirmed summary', header: { ...base.header, summary: 'different header summary' } };
  const fake = fakeChat({ replies: [{ text: JSON.stringify({ reply: 'ok', draft: candidate }), candidate: 'model-a' }] });
  const service = createDraftService({ stateDir, factory, version: 1, chat: fake.port });
  const draft = await service.open(scope, { kind: 'new', name: 'sum-base', summary: 'base' });
  const chatted = await service.chat(scope, draft.id, { ifRevision: 1, message: 'suggest' }, new AbortController().signal);
  const assistant = chatted.conversation[chatted.conversation.length - 1]!;
  assert.ok(assistant.role === 'assistant' && assistant.proposal);
  assert.deepEqual([assistant.proposal.summary, assistant.proposal.header.summary], ['confirmed summary', 'confirmed summary']);
  const applied = await service.apply(scope, draft.id, { ifRevision: chatted.revision, proposalId: assistant.proposal.id });
  assert.deepEqual([applied.summary, applied.header.summary], ['confirmed summary', 'confirmed summary']);
  const saved = await service.save(scope, draft.id, { ifRevision: applied.revision });
  assert.equal(saved.header.summary, 'confirmed summary');
  assert.ok(saved.files['LANE.md']!.includes('summary: confirmed summary'));
});
test('manual edit during model wait is preserved and its proposal becomes stale', async t => {
  const { factory, stateDir, scope } = await setup(t);
  let releaseAsk!: () => void;
  let askStarted!: () => void;
  const started = new Promise<void>(resolve => { askStarted = resolve; });
  const wait = new Promise<void>(resolve => { releaseAsk = resolve; });
  const fake = fakeChat({
    replies: [async () => {
      askStarted();
      await wait;
      return { text: JSON.stringify({ reply: 'late suggestion', draft: validCandidate('late-lane') }), candidate: 'model-a' };
    }],
  });
  const service = createDraftService({ stateDir, factory, version: 1, chat: fake.port });
  const draft = await service.open(scope, { kind: 'new', name: 'race', summary: 's' });
  const seeded = await service.update(scope, draft.id, { ifRevision: 1, body: 'before' });
  const chatting = service.chat(scope, draft.id, { ifRevision: seeded.revision, message: 'go' }, new AbortController().signal);
  await started;
  const during = await service.read(scope, draft.id);
  assert.deepEqual([during.revision, during.conversation.length], [seeded.revision, 0]);
  const manual = await service.update(scope, draft.id, { ifRevision: during.revision, body: 'manual during wait', input: 'typed during wait' });
  releaseAsk();
  const result = await chatting;
  assert.deepEqual([result.body, result.input, result.revision], ['manual during wait', 'typed during wait', manual.revision + 1]);
  assert.deepEqual(result.conversation.map(m => m.role), ['user', 'assistant']);
  const last = result.conversation[result.conversation.length - 1]!;
  assert.ok(last.role === 'assistant' && last.proposal);
  await assert.rejects(service.apply(scope, draft.id, { ifRevision: result.revision, proposalId: last.proposal.id }), isLaneError('lane-stale'));
  assert.equal((await service.read(scope, draft.id)).body, 'manual during wait');
});
test('failure, abort and close write nothing and retry with the same revision succeeds', async t => {
  const { factory, stateDir, scope } = await setup(t);
  const fake = fakeChat({
    replies: [() => { throw new Error('model crashed'); }, { text: '{"reply":"recovered","draft":null}', candidate: 'model-a' }],
  });
  const service = createDraftService({ stateDir, factory, version: 1, chat: fake.port });
  const draft = await service.open(scope, { kind: 'new', name: 'retry', summary: 's' });
  const seeded = await service.update(scope, draft.id, { ifRevision: 1, input: 'please retry' });
  await assert.rejects(service.chat(scope, draft.id, { ifRevision: seeded.revision, message: 'please retry' }, new AbortController().signal), isLaneError('lane-unavailable'));
  const failed = await service.read(scope, draft.id);
  assert.deepEqual([failed.revision, failed.input, failed.conversation.length], [seeded.revision, 'please retry', 0]);
  const retried = await service.chat(scope, draft.id, { ifRevision: seeded.revision, message: 'please retry' }, new AbortController().signal);
  assert.deepEqual([retried.revision, retried.input, retried.conversation.length, retried.conversation[0]!.role, retried.conversation[1]!.role, retried.conversation[1]!.text],
    [seeded.revision + 1, '', 2, 'user', 'assistant', 'recovered']);
  const abortFake = fakeChat({ replies: [abortableReply, { text: '{"reply":"after abort","draft":null}', candidate: 'model-a' }] });
  const abortService = createDraftService({ stateDir, factory, version: 1, chat: abortFake.port });
  const draft2 = await abortService.open(scope, { kind: 'new', name: 'abortable', summary: 's' });
  const seeded2 = await abortService.update(scope, draft2.id, { ifRevision: 1, input: 'abort me' });
  const controller = new AbortController();
  const abortedChat = abortService.chat(scope, draft2.id, { ifRevision: seeded2.revision, message: 'abort me' }, controller.signal);
  while (abortFake.calls.length < 1) await sleep(5);
  controller.abort();
  await assert.rejects(abortedChat, (err: unknown) => err instanceof Error || err instanceof LaneError);
  const aborted = await abortService.read(scope, draft2.id);
  assert.deepEqual([aborted.revision, aborted.input, aborted.conversation.length], [seeded2.revision, 'abort me', 0]);
  const recovered = await abortService.chat(scope, draft2.id, { ifRevision: seeded2.revision, message: 'abort me' }, new AbortController().signal);
  assert.deepEqual([recovered.revision, recovered.input, recovered.conversation.length, recovered.conversation[1]!.text],
    [seeded2.revision + 1, '', 2, 'after abort']);
  const closeFake = fakeChat({ replies: [abortableReply, { text: '{"reply":"after close","draft":null}', candidate: 'model-a' }] });
  const closeService = createDraftService({ stateDir, factory, version: 1, chat: closeFake.port });
  const draft3 = await closeService.open(scope, { kind: 'new', name: 'closable', summary: 's' });
  const seeded3 = await closeService.update(scope, draft3.id, { ifRevision: 1, input: 'close me' });
  const closingChat = closeService.chat(scope, draft3.id, { ifRevision: seeded3.revision, message: 'close me' }, new AbortController().signal);
  while (closeFake.calls.length < 1) await sleep(5);
  closeService.close();
  await assert.rejects(closingChat, isLaneError('lane-unavailable'));
  const closed = await closeService.read(scope, draft3.id);
  assert.deepEqual([closed.revision, closed.input, closed.conversation.length], [seeded3.revision, 'close me', 0]);
  assert.equal(closeFake.calls[0]!.signal.aborted, true);
  const afterClose = await closeService.chat(scope, draft3.id, { ifRevision: seeded3.revision, message: 'close me' }, new AbortController().signal);
  assert.deepEqual([afterClose.revision, afterClose.conversation[1]!.text], [seeded3.revision + 1, 'after close']);
});
test('discard and save abort an in-flight chat without leaving the service busy', async t => {
  const { factory, stateDir, scope } = await setup(t);
  const aborted: AbortSignal[] = [];
  const makePort = () => fakeChat({
    replies: [async (call) => {
      aborted.push(call.signal);
      await new Promise<never>((_, reject) => {
        if (call.signal.aborted) reject(new Error('aborted'));
        call.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
      return { text: '{}', candidate: '' };
    }],
  });
  const discardPort = makePort();
  const service = createDraftService({ stateDir, factory, version: 1, chat: discardPort.port });
  const draft = await service.open(scope, { kind: 'new', name: 'discard-busy', summary: 's' });
  const chat1 = service.chat(scope, draft.id, { ifRevision: 1, message: 'hi' }, new AbortController().signal);
  const chat1Rejected = assert.rejects(chat1, isCanceled);
  while (discardPort.calls.length === 0) await sleep(5);
  const pending = await service.read(scope, draft.id);
  assert.deepEqual([pending.revision, pending.conversation.length], [1, 0]);
  await service.discard(scope, draft.id);
  assert.equal(aborted[0]!.aborted, true);
  await chat1Rejected;
  await assert.rejects(service.read(scope, draft.id), isLaneError('lane-not-found'));
  const savePort = makePort();
  const saveService = createDraftService({ stateDir, factory, version: 1, chat: savePort.port });
  const draft2 = await saveService.open(scope, { kind: 'new', name: 'save-busy', summary: 's' });
  const ready = await saveService.update(scope, draft2.id, { ifRevision: 1, header: { format: 1, lane: 'save-busy', summary: 's', steps: [{ id: 'work', run: 'session' as const, brief: 'steps/work.md' }] }, files: { 'steps/work.md': 'do\n' } });
  const chat2 = saveService.chat(scope, draft2.id, { ifRevision: ready.revision, message: 'hi' }, new AbortController().signal);
  const chat2Rejected = assert.rejects(chat2, isCanceled);
  while (savePort.calls.length === 0) await sleep(5);
  const during = await saveService.read(scope, draft2.id);
  assert.deepEqual([during.revision, during.conversation.length], [ready.revision, 0]);
  const saved = await saveService.save(scope, draft2.id, { ifRevision: during.revision });
  assert.equal(saved.header.lane, 'save-busy');
  assert.equal(aborted[1]!.aborted, true);
  await chat2Rejected;
  await assert.rejects(saveService.read(scope, draft2.id), isLaneError('lane-not-found'));
});
