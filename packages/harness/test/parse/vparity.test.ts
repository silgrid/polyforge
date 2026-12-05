// vparity.test.ts — parity with the workstation's adapters, the reference parser (polyforge#286 dev.29 HX1, R4/O3).
//
// The workstation's own Claude and Pi adapters (apps/workstation/service/adapters/{claude,pi}.ts, imported read-only)
// run against their own fixture CLIs (adapters/fixtures/claude.mjs, pi.mjs) through a capture wrapper that keeps the
// exact stdout bytes the adapter read. The captured stream then goes through the shared decoder (decodeClaude /
// decodePi, ClaudeContextUsage, claudeReportedModel), and a projection that keeps V's own rules for which records
// count (its frame()/receive() gating, written out below) must give exactly the facts V emitted: every tool start
// (id, name, args), tool end (id, name, error), text delta (index, text), assistant reply text, context usage
// (used tokens, window, totals), turn error text and the reported model — and for Pi every forwarded event
// (type, call, tool, role, stop reason, error flag, assistant event). V's own UI projection (result bounding,
// sub-agent panels, dialogs, background tasks) stays V's and is not compared.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { ClaudeContextUsage, claudeReportedModel, decodeClaude, decodePi, type ClaudeRecord, type PiRecord } from '@polyforge/harness/parse';
import { repoRoot } from './helpers.ts';

type Frame = Record<string, any>;
const adapters = `${repoRoot}apps/workstation/service/adapters/`;
const opts = { timeout: 60_000 };

/** A wrapper that runs the fixture CLI in-process and appends every stdout write of the session launch to `capture`. */
async function captureWrapper(path: string, fixture: string, capture: string): Promise<void> {
  await writeFile(path, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
if (process.argv.includes('--session-id') || process.argv.includes('--resume')) {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => { appendFileSync(${JSON.stringify(capture)}, chunk); return write(chunk, ...rest); };
}
await import(${JSON.stringify(pathToFileURL(fixture).href)});
`, { mode: 0o700 });
  await chmod(path, 0o700);
}

/** The adapter's lines, as its LineSplitter cut them (on \n; the \r stays and the decoder trims it). */
function capturedLines(capture: string): string[] {
  if (!existsSync(capture)) return [];
  const text = readFileSync(capture, 'utf8');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** Waits until `ready()` holds and then until the event count stops moving (the adapter has read everything). */
async function settle(events: unknown[], ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, 'the adapter did not settle');
    await pause(10);
  }
  let seen = -1;
  while (seen !== events.length) {
    seen = events.length;
    await pause(150);
  }
}

function withEnv(vars: Record<string, string | undefined>): () => void {
  const previous = Object.keys(vars).map(key => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

// ---------------- Claude ----------------

type ClaudeFacts = {
  toolStarts: unknown[][];
  toolEnds: unknown[][];
  deltas: unknown[][];
  replies: string[];
  usage: unknown[];
  errors: string[];
  model: string | undefined;
};

/** The facts V's Claude adapter emitted (its events and its options face). */
function claudeFactsOfV(events: Frame[], model: string | undefined): ClaudeFacts {
  return {
    toolStarts: events.filter(e => e.type === 'tool_execution_start').map(e => [e.toolCallId, e.toolName, e.args]),
    toolEnds: events.filter(e => e.type === 'tool_execution_end').map(e => [e.toolCallId, e.toolName, e.isError]),
    deltas: events.filter(e => e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta')
      .map(e => [e.assistantMessageEvent.contentIndex, e.assistantMessageEvent.delta]),
    replies: events.filter(e => e.type === 'message_end' && e.message?.role === 'assistant')
      .map(e => (e.message.content as Frame[]).map(block => block.text).join('\n')),
    usage: events.filter(e => e.type === 'context_usage')
      .map(e => ({ usedTokens: e.usedTokens, contextWindow: e.contextWindow, totals: e.stats?.totals })),
    errors: events.filter(e => e.type === 'prompt_error').map(e => e.errorMessage),
    model,
  };
}

/**
 * The same facts from the shared decoder: V claude.ts frame()'s record gating for these facts (a session's own
 * top-level records within its turns), with the shared ClaudeContextUsage fold standing in for V's report*.
 */
function claudeFactsOfShared(records: ClaudeRecord[], sessionId: string): ClaudeFacts {
  const facts: ClaudeFacts = { toolStarts: [], toolEnds: [], deltas: [], replies: [], usage: [], errors: [], model: undefined };
  const usage = new ClaudeContextUsage();
  const tools = new Map<string, { name: string; ended: boolean }>();
  const blocks = new Map<number, string>();
  let categories = false;
  const reportModel = (value: unknown) => { facts.model = claudeReportedModel(value) ?? facts.model; };
  const finishReply = (texts: string[]) => {
    if (texts.length) facts.replies.push(texts.join('\n'));
    blocks.clear();
  };
  const flushReply = () => {
    if (blocks.size) finishReply([...blocks].sort(([a], [b]) => a - b).map(([, text]) => text).filter(Boolean));
  };
  const endTool = (id: unknown, isError: boolean) => {
    const call = typeof id === 'string' ? tools.get(id) : undefined;
    if (!call || call.ended) return;
    call.ended = true;
    facts.toolEnds.push([id, call.name, isError]);
  };
  const emitUsage = () => {
    if (usage.usedTokens === undefined && usage.contextWindow === undefined && !usage.totals && !categories) return;
    facts.usage.push({ usedTokens: usage.usedTokens, contextWindow: usage.contextWindow, totals: usage.totals });
  };
  for (const rec of records) {
    if (!rec.json) continue; // V: a non-JSON line (a startup notice) is no record
    const raw = rec.raw;
    if (typeof raw.session_id === 'string' && raw.session_id !== sessionId) continue;
    if (rec.type === 'control_request' || rec.type === 'control_cancel_request' || rec.type === 'command_lifecycle') continue;
    if (rec.type === 'control_response') {
      // the get_context_usage reply (the fixture answers no other host request in these turns)
      const response: Frame = raw.response ?? {};
      if (response.subtype !== 'success') { categories = false; emitUsage(); continue; }
      const reply = response.response ?? {};
      categories = Array.isArray(reply.categories) && reply.categories.length > 0;
      usage.reportApiUsage(reply.apiUsage);
      emitUsage();
      continue;
    }
    if (raw.parent_tool_use_id) continue; // a sub-agent's record: its panel, not the turn's facts
    if (rec.type === 'system' && rec.subtype === 'init') reportModel(raw.model);
    if (rec.type === 'stream_event') {
      const event = rec.event;
      if (event.type === 'message_start') {
        flushReply();
        reportModel(event.message.model);
        usage.reportUsage(event.message.usage, event.raw.message);
        continue;
      }
      if (event.type === 'message_delta') {
        usage.reportUsage(event.raw.usage);
        continue;
      }
      const index = event.index;
      if (index === undefined || index < 0 || index > 10_000) continue;
      if (event.type === 'content_block_start' && event.contentBlock.type === 'text') {
        const text = typeof event.contentBlock.text === 'string' ? event.contentBlock.text : '';
        blocks.set(index, text);
        if (text) facts.deltas.push([index, text]);
      } else if (event.type === 'content_block_delta' && blocks.has(index) && event.deltaType === 'text_delta' &&
          typeof (event.raw.delta as Frame).text === 'string') {
        blocks.set(index, blocks.get(index) + event.deltaText);
        facts.deltas.push([index, event.deltaText]);
      }
    } else if (rec.type === 'assistant') {
      reportModel(rec.message.model);
      usage.reportUsage(rec.message.usage, raw.message);
      const texts = typeof rec.message.content === 'string' ? (rec.message.content ? [rec.message.content] : [])
        : rec.message.blocks.filter(b => b.type === 'text' && b.text).map(b => b.text);
      if (texts.length) finishReply(texts);
      for (const b of rec.message.blocks) {
        if (b.type !== 'tool_use' || !b.id || !b.name || tools.has(b.id)) continue;
        tools.set(b.id, { name: b.name, ended: false });
        facts.toolStarts.push([b.id, b.name, b.input]);
      }
    } else if (rec.type === 'user' && !rec.isReplay) {
      for (const b of rec.message.blocks) if (b.type === 'tool_result') endTool(b.toolUseId, b.isError);
    } else if (rec.type === 'system' && rec.subtype === 'permission_denied' && typeof raw.tool_name === 'string') {
      endTool(raw.tool_use_id, true);
    } else if (rec.type === 'result') {
      flushReply();
      for (const item of Array.isArray(raw.permission_denials) ? raw.permission_denials : []) {
        if (typeof item?.tool_name === 'string' && item.tool_name) endTool(item.tool_use_id, true);
      }
      tools.clear();
      let error: string | undefined;
      if (rec.isError || (typeof raw.subtype === 'string' && raw.subtype !== 'success')) {
        const errors = rec.errors.join('\n');
        error = (rec.result ? rec.result : errors || String(raw.subtype ?? 'Claude 运行失败。')).slice(0, 2000);
      }
      usage.reportContextWindow(rec.modelUsage, facts.model);
      usage.reportTotals(raw);
      emitUsage();
      if (error) facts.errors.push(error);
    }
  }
  return facts;
}

test('V parity (Claude): the fixture CLI\'s stream through the shared decoder gives the facts V\'s adapter emitted', opts, async t => {
  const root = await mkdtemp(join(tmpdir(), 'hx1-vparity-claude-'));
  const capture = join(root, 'stdout.jsonl');
  const wrapper = join(root, 'claude-capture.mjs');
  await captureWrapper(wrapper, `${adapters}fixtures/claude.mjs`, capture);
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  const stateDir = join(root, 'state');
  await mkdir(home);
  await mkdir(cwd);
  await mkdir(stateDir);
  const restore = withEnv({
    PF_STATION_CLAUDE: wrapper,
    PF_STATION_CLAUDE_FIXTURE_LOG: join(root, 'fixture.jsonl'),
    PF_STATION_CLAUDE_FIXTURE_RECORDINGS: `${repoRoot}test/fixtures/transcripts/claude-2.1.319/`,
    PF_STATION_CLAUDE_FIXTURE_REPLAY: undefined,
    PF_STATION_CLAUDE_FIXTURE_PERMISSION: undefined,
    PF_STATION_CLAUDE_FIXTURE_USAGE: undefined,
    HOME: home,
    POLYFORGE_DATA_DIR: join(root, 'pf data'),
    CLAUDE_CONFIG_DIR: undefined,
    CLAUDECODE: undefined,
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
  });
  t.after(async () => {
    restore();
    await rm(root, { recursive: true, force: true });
  });
  const { claude } = await import(`${adapters}fixtures/claude-adapter.ts`) as { claude: { start(input: Frame): Promise<Frame> } };
  const events: Frame[] = [];
  const exit = Promise.withResolvers<unknown>();
  const id = randomUUID();
  const runtime = await claude.start({ id, cwd, stateDir, onEvent: (event: Frame) => events.push(event), onExit: exit.resolve });
  const prompts = ['hello', 'tool sequence', 'subagent sequence', 'usage stats', 'synthetic', 'error', 'background shell', 'after tool sequence'];
  for (const [i, prompt] of prompts.entries()) {
    await runtime.prompt(prompt);
    await settle(events, () => events.filter(e => e.type === 'agent_settled').length === i + 1);
  }
  const model = runtime.options().model?.id as string | undefined;
  runtime.close();
  await exit.promise;

  const lines = capturedLines(capture);
  const records = lines.map(decodeClaude).filter((rec): rec is ClaudeRecord => rec !== null);
  const v = claudeFactsOfV(events, model);
  const shared = claudeFactsOfShared(records, id);
  // the comparison is not vacuous: every fact kind occurs
  assert.ok(lines.length > 60, `captured lines ${lines.length}`);
  assert.ok(v.toolStarts.length >= 14 && v.toolEnds.length >= 13 && v.deltas.length >= 6 && v.replies.length >= 5, JSON.stringify(v).slice(0, 400));
  assert.ok(v.usage.length >= 10 && v.errors.length === 2 && v.model === 'fixture-model', JSON.stringify({ usage: v.usage, errors: v.errors, model: v.model }));
  assert.deepEqual(shared.toolStarts, v.toolStarts);
  assert.deepEqual(shared.toolEnds, v.toolEnds);
  assert.deepEqual(shared.deltas, v.deltas);
  assert.deepEqual(shared.replies, v.replies);
  assert.deepEqual(shared.usage, v.usage);
  assert.deepEqual(shared.errors, v.errors);
  assert.equal(shared.model, v.model);
});

// ---------------- Pi ----------------

// The events V's Pi adapter makes itself (not forwarded records).
const hostEvents = new Set(['prompt_done', 'prompt_error', 'context_usage', 'extension_ui_closed', 'subagent_update', 'background_task']);

const piFact = (e: Frame) => [e.type, e.toolCallId, e.toolName, e.message?.role, e.message?.stopReason, e.isError, e.assistantMessageEvent?.type];

/** V pi.ts receive()'s forwarding rule over the shared decoder's records: what reaches the page, in order. */
function piForwardedByShared(records: PiRecord[]): { facts: unknown[][]; invalidAt: number } {
  const facts: unknown[][] = [];
  for (const [i, rec] of records.entries()) {
    if (!rec.json || typeof rec.raw.type !== 'string') return { facts, invalidAt: i }; // V: an invalid record ends the session
    const raw = rec.raw;
    if (rec.type === 'response') continue;
    if (rec.type.startsWith('tool_execution_')) {
      if (!rec.toolCallId || !rec.toolName) continue;
      if (rec.type === 'tool_execution_update' && !Object.hasOwn(raw, 'partialResult')) continue;
      if (rec.type === 'tool_execution_end' && (typeof raw.isError !== 'boolean' || !Object.hasOwn(raw, 'result'))) continue;
      facts.push([rec.type, rec.toolCallId, rec.toolName, undefined, undefined, rec.type === 'tool_execution_end' ? raw.isError : undefined, undefined]);
      continue;
    }
    if (rec.type === 'turn_end' || rec.type === 'entry_appended' ||
        ((rec.type === 'message_start' || rec.type === 'message_end') && rec.message.role === 'toolResult')) continue;
    if (rec.type === 'agent_end') { facts.push(['agent_end', undefined, undefined, undefined, undefined, undefined, undefined]); continue; }
    facts.push(piFact(raw));
  }
  return { facts, invalidAt: -1 };
}

test('V parity (Pi): the fixture CLI\'s stream through the shared decoder forwards exactly what V\'s adapter forwarded', opts, async t => {
  const root = await mkdtemp(join(tmpdir(), 'hx1-vparity-pi-'));
  const capture = join(root, 'stdout.jsonl');
  const wrapper = join(root, 'pi-capture.mjs');
  await captureWrapper(wrapper, `${adapters}fixtures/pi.mjs`, capture);
  const cwd = join(root, 'work');
  const stateDir = join(root, 'state');
  await mkdir(cwd);
  await mkdir(stateDir);
  // pf's data dir is the test's: the session's NODE_COMPILE_CACHE lies under it (F3).
  const restore = withEnv({ PF_STATION_PI: wrapper, PF_STATION_PASSWORD: undefined, PI_WEB_PASSWORD: undefined, PF_STATION_PI_FIXTURE_ARGS: undefined,
    POLYFORGE_DATA_DIR: join(root, 'pf data') });
  t.after(async () => {
    restore();
    await rm(root, { recursive: true, force: true });
  });
  const { pi } = await import(`${adapters}pi.ts`) as { pi: { start(input: Frame): Promise<Frame> } };
  const events: Frame[] = [];
  const exit = Promise.withResolvers<unknown>();
  const runtime = await pi.start({ id: randomUUID(), cwd, stateDir, onEvent: (event: Frame) => events.push(event), onExit: exit.resolve });
  const prompts = ['你好 hello', 'tool sequence', 'edit sequence', 'report usage', 'settle normally before abort', 'handled before native run'];
  for (const [i, prompt] of prompts.entries()) {
    await runtime.prompt(prompt);
    await settle(events, () => events.filter(e => e.type === 'prompt_done').length === i + 1);
  }
  // The last prompt makes the fixture print a line that is no JSON record: V ends the session on it.
  await runtime.prompt('malformed').catch(() => undefined);
  const failure = await exit.promise;
  assert.match(String(failure), /invalid JSONL record/);

  const records = capturedLines(capture).map(decodePi).filter((rec): rec is PiRecord => rec !== null);
  const v = events.filter(e => !hostEvents.has(e.type)).map(piFact);
  const shared = piForwardedByShared(records);
  assert.ok(v.length >= 25, `forwarded events ${v.length}`);
  assert.ok(v.some(f => f[0] === 'tool_execution_end' && f[5] === true) && v.some(f => f[0] === 'message_end' && f[3] === 'user'));
  assert.deepEqual(shared.facts, v);
  assert.equal(records[shared.invalidAt]?.raw.type, undefined);
  assert.equal(shared.invalidAt, records.length - 1);
});
