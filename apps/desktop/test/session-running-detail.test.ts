// carries: apps/desktop/src/renderer/session-running.ts, packages/contract/src/wire/client/wire.ts, packages/session/src/pi-background.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BackgroundTask } from '../../../packages/contract/src/index.ts';
import { mergeLog, runningWork } from '../src/renderer/session-running.ts';
import { backgroundOutput, backgroundTask, backgroundTranscript } from '../../../packages/contract/src/index.ts';

type Run = { key: string; name: string; args?: Record<string, unknown>; agent?: { status: string; startedAt?: number }; startedAt?: number };
const runs = (live: boolean, ...items: Run[]) => ({ live, current: new Map(items.map(item => [item.key, item])) });
const task = (taskId: string, fields: Partial<BackgroundTask> = {}): BackgroundTask =>
  ({ taskId, kind: 'bash', label: taskId, status: 'running', ...fields });

test('a Pi background sub-agent lists among the sub-agents by its start; tasks follow; Pi work names its detail', () => {
  const list = runningWork(runs(true, { key: 'live', name: 'Agent', agent: { status: 'running', startedAt: 3_000 } }), [], [
    task('build', { startedAt: 1_000, detail: 'output' }),
    task('helper', { kind: 'agent', label: '后台核对', startedAt: 2_000, detail: 'transcript', toolKey: 'k-helper' }),
    task('claude-bash', { startedAt: 500 }),
  ]);
  assert.deepEqual(list, [
    { key: 'task:helper', kind: 'agent', name: '后台核对', startedAt: 2_000, target: 'k-helper', task: 'helper' },
    { key: 'live', kind: 'agent', name: 'Agent', startedAt: 3_000, target: 'live' },
    { key: 'task:claude-bash', kind: 'bash', name: 'claude-bash', startedAt: 500 },
    { key: 'task:build', kind: 'bash', name: 'build', startedAt: 1_000, task: 'build' },
  ]);
});

test('a sub-agent the live turn reports on and the runtime lists as Pi background work is listed once and opens the detail', () => {
  const list = runningWork(runs(true, { key: 'card', name: 'Agent', args: { description: '后台核对' }, agent: { status: 'running', startedAt: 1 } }), [],
    [task('agent-1', { kind: 'agent', label: '后台核对', toolKey: 'card', detail: 'transcript', startedAt: 1 })]);
  assert.deepEqual(list, [{ key: 'card', kind: 'agent', name: '后台核对', startedAt: 1, target: 'card', task: 'agent-1' }]);
});

const excerpt = (text: string, startByte: number, totalBytes?: number) => {
  const endByte = startByte + new TextEncoder().encode(text).length;
  return { text, startByte, endByte, totalBytes: totalBytes ?? endByte };
};

test('a log grows at its end from each tail and at its start from each read back, byte-exact across multi-byte text', () => {
  const full = '甲乙丙丁\nline 2\n戊己庚辛\n';
  const bytes = new TextEncoder().encode(full);
  const slice = (start: number, end: number) => excerpt(new TextDecoder().decode(bytes.subarray(start, end)), start, bytes.length);
  // Character boundaries: 甲乙丙丁 is 12 bytes, \n 1, line 2\n 7, 戊己庚辛\n 13.
  let log = mergeLog(undefined, slice(20, 33));
  assert.deepEqual(log, { text: '戊己庚辛\n', start: 20, end: 33, total: 33 });
  log = mergeLog(log, slice(13, 20));
  assert.equal(log.text, 'line 2\n戊己庚辛\n');
  log = mergeLog(log, slice(0, 13));
  assert.deepEqual(log, { text: full, start: 0, end: 33, total: 33 });
  // A newer tail overlapping what was read keeps the bytes before it, then the tail.
  log = mergeLog(log, excerpt('庚辛\n壬癸\n', 26, 40));
  assert.deepEqual(log, { text: '甲乙丙丁\nline 2\n戊己庚辛\n壬癸\n', start: 0, end: 40, total: 40 });
  // The same tail again changes nothing.
  assert.deepEqual(mergeLog(log, excerpt('壬癸\n', 33, 40)), log);
});

test('a tail past the end read so far starts the log over; the bytes between are read back on scrolling', () => {
  const log = mergeLog(undefined, excerpt('old\n', 0));
  assert.deepEqual(mergeLog(log, excerpt('new\n', 10_000, 10_004)), { text: 'new\n', start: 10_000, end: 10_004, total: 10_004 });
});

test('the host\'s log excerpt is read as pi-web\'s BgTaskOutput; inconsistent ranges are refused', () => {
  assert.deepEqual(backgroundOutput({ text: 'ok\n', startByte: 5, endByte: 8, totalBytes: 8, logPath: '/x/log', truncated: true, tail: true }),
    { text: 'ok\n', startByte: 5, endByte: 8, totalBytes: 8 });
  assert.equal(backgroundOutput({ text: 'ok', startByte: 9, endByte: 8, totalBytes: 8 }), undefined);
  assert.equal(backgroundOutput({ text: 'ok', startByte: 0, endByte: 9, totalBytes: 8 }), undefined);
  assert.equal(backgroundOutput({ text: 1, startByte: 0, endByte: 0, totalBytes: 0 }), undefined);
});

test('a sub-agent\'s session reads its prompts, replies and tool rows for that agent only', () => {
  const response = { agentId: 'a-1', subagentType: 'explore', context: { hasMore: false, messages: [
    { role: 'user', content: '核对 README' },
    { type: 'tool', toolKey: 'k', toolName: 'read', args: { path: 'README.md' }, ended: true, isError: false, output: '…' },
    { type: 'tool', toolName: 'bash', args: { command: 'ls' } },
    { type: 'tool', toolName: 'grep', ended: true, isError: true },
    { role: 'assistant', content: [{ type: 'text', text: '完成' }] },
    { role: 'custom', content: 'ignored' },
  ] } };
  assert.deepEqual(backgroundTranscript(response, 'a-1'), { subagentType: 'explore', hasMore: false, rows: [
    { kind: 'message', message: { role: 'user', text: '核对 README' } },
    { kind: 'tool', name: 'read', status: 'success', args: { path: 'README.md' } },
    { kind: 'tool', name: 'bash', status: 'running', args: { command: 'ls' } },
    { kind: 'tool', name: 'grep', status: 'error' },
    { kind: 'message', message: { role: 'assistant', text: '完成' } },
  ] });
  assert.equal(backgroundTranscript(response, 'a-2'), undefined);
  assert.equal(backgroundTranscript({ agentId: 'a-1', subagentType: '../x', context: { messages: [] } }, 'a-1')?.subagentType, undefined);
});

// The host's side of the same contract (packages/session/src/pi-background.ts), read from a Pi extension's data under a
// scratch HOME: what the page parses and stitches together is what the host serves.
test('the host\'s log pages, read back from the tail, stitch into the whole log, multi-byte text included', async () => {
  const { mkdtemp, mkdir, writeFile, appendFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = await mkdtemp(join(tmpdir(), 'e3-pi-log-'));
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    const { piBackgroundOutput } = await import('../../../packages/session/src/pi-background.ts');
    const dir = join(home, '.pi', 'agent', 'polyforge', 'bg-tasks', 'session-1', 'task-1');
    await mkdir(dir, { recursive: true });
    const full = Array.from({ length: 700 }, (_, at) => `第 ${at} 行 构建输出 ✓ ${'é'.repeat(at % 7)}\n`).join('');
    await writeFile(join(dir, 'log'), full);
    const read = async (before?: number) => {
      const output = backgroundOutput(await piBackgroundOutput('session-1', 'task-1', 8192, before));
      assert.ok(output);
      return output;
    };
    let log = mergeLog(undefined, await read());
    assert.ok(log.start > 0);
    while (log.start > 0) {
      const before = log.start;
      const page = await read(before);
      assert.equal(page.endByte, before);
      log = mergeLog(log, page);
    }
    assert.equal(log.text, full);
    // The log grows; the next tail continues it.
    await appendFile(join(dir, 'log'), '新的一行 ✓\n');
    log = mergeLog(log, await read());
    assert.equal(log.text, `${full}新的一行 ✓\n`);
    assert.equal(log.total, Buffer.byteLength(log.text));
  } finally {
    process.env.HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test('the host\'s sub-agent session reads as the drawer\'s profile, tool calls and messages', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = await mkdtemp(join(tmpdir(), 'e3-pi-agent-'));
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    const { piBackgroundTranscript } = await import('../../../packages/session/src/pi-background.ts');
    const agentId = '6f1d2c3b-0a9e-4c8d-b7a6-5e4f3d2c1b0a';
    const dir = join(home, '.pi', 'agent', 'polyforge', 'subagents', 'session-1', agentId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'agent.json'), JSON.stringify({ agentId, sessionId: 'session-1', subagentType: 'explore', status: 'running' }));
    const entry = (message: object) => JSON.stringify({ type: 'message', id: Math.random().toString(16).slice(2), message });
    await writeFile(join(dir, `2026-12-01T11-00-00_${agentId}.jsonl`), [
      JSON.stringify({ type: 'session', id: agentId }),
      entry({ role: 'user', content: [{ type: 'text', text: '核对 README' }], timestamp: 1 }),
      entry({ role: 'assistant', content: [{ type: 'text', text: '先读文件。' }, { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'README.md' } },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'grep -n 运行中 README.md' } }] }),
      entry({ role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: '…' }], isError: false }),
      '',
    ].join('\n'));
    const transcript = backgroundTranscript(await piBackgroundTranscript('session-1', agentId, 100), agentId);
    assert.deepEqual(transcript, { subagentType: 'explore', hasMore: false, rows: [
      { kind: 'message', message: { role: 'user', text: '核对 README', timestamp: 1 } },
      { kind: 'message', message: { role: 'assistant', text: '先读文件。' } },
      { kind: 'tool', name: 'read', status: 'success', args: { path: 'README.md' } },
      { kind: 'tool', name: 'bash', status: 'running', args: { command: 'grep -n 运行中 README.md' } },
    ] });
  } finally {
    process.env.HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test('a log that keeps growing at its end keeps its last `limit` bytes, cut at a character boundary', () => {
  // Each poll answers the last 12 bytes; the task writes 6 more bytes (two 3-byte characters) between polls.
  const written = '甲乙丙丁戊己庚辛壬癸'.repeat(4);
  const bytes = new TextEncoder().encode(written);
  const tail = (end: number) => excerpt(new TextDecoder().decode(bytes.subarray(end - 12, end)), end - 12, end);
  let log = mergeLog(undefined, tail(12), 20);
  for (let end = 18; end <= bytes.length; end += 6) log = mergeLog(log, tail(end), 20);
  const kept = new TextEncoder().encode(log.text).length;
  assert.ok(kept <= 20 && kept > 16, `${kept} bytes kept`);
  assert.deepEqual({ start: log.start, end: log.end }, { start: bytes.length - kept, end: bytes.length });
  assert.equal(log.text, written.slice(-kept / 3));
});

test('steerable survives the page\'s parse only on a running sub-agent; other values and kinds drop it', () => {
  const base = { taskId: 'a-1', kind: 'agent', label: 'scan', status: 'running', detail: 'transcript' };
  assert.deepEqual(backgroundTask({ ...base, steerable: true }), { taskId: 'a-1', kind: 'agent', label: 'scan', status: 'running', detail: 'transcript', steerable: true });
  for (const value of [{ ...base }, { ...base, steerable: 'yes' }, { ...base, steerable: true, status: 'completed' },
    { ...base, steerable: true, kind: 'bash', detail: 'output' }]) {
    assert.equal(backgroundTask(value)?.steerable, undefined, JSON.stringify(value));
  }
});
