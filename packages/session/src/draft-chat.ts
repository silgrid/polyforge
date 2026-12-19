import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { candidateString, harnessFacts, readCandidate, type CandidateHarness } from '@polyforge/contract';
import { claudeIsolationEnv } from '@polyforge/contract/host';
import { PfError, errorText, startErrorText } from '@polyforge/kernel';
import { launchEnvironment } from './driver.ts';
import { attachOnce, MaxLineBytes, type Stdio } from './frame/index.ts';
import { antigravityFacts, antigravityId, effortArgs } from './harness/index.ts';
import { claudeIsolationArgs, claudeToolArgs, nodeCompileCacheDir, startHarness, withEnv, type Derivation } from './runtime/spawn/index.ts';

export type DraftChatRequest = {
  candidates: readonly string[];
  system: string;
  prompt: string;
  cwd: string;
  signal: AbortSignal;
  executable(harness: CandidateHarness): string | undefined;
  baseEnv: NodeJS.ProcessEnv;
  state: string;
  variables?: Readonly<Record<string, string>>;
  timeoutMs?: number;
};

export type DraftChatResult = { text: string; candidate: string };

type Candidate = { harness: CandidateHarness; model: string; effort: string };
const DefaultTimeoutMs = 120_000;
const TerminateBoundMs = 5_000;

function buildArgs(candidate: Candidate, system: string): string[] {
  const model = ['--model', candidate.model];
  const effort = effortArgs(candidate) ?? [];
  switch (candidate.harness) {
    case 'claude':
      return ['-p', ...claudeIsolationArgs(), '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
        ...model, ...effort, ...claudeToolArgs(''), '--system-prompt', system];
    case 'pi':
      return ['-p', '--mode', 'json', '--no-session', '--offline', '--no-extensions', '--no-approve', '--no-mcp',
        '--no-skills', '--no-prompt-templates', '--no-tools', '--no-context-files',
        ...model, ...effort, '--system-prompt', system];
    default: {
      const unhandled: never = candidate.harness;
      throw new Error(`Unsupported draft harness: ${String(unhandled)}`);
    }
  }
}

function buildEnv(harness: CandidateHarness, baseEnv: NodeJS.ProcessEnv, additions: Record<string, string>,
  variables?: Readonly<Record<string, string>>): Record<string, string> {
  const env = launchEnvironment(harness, { kind: 'task', env: additions, secrets: [] }, baseEnv, variables);
  switch (harness) {
    case 'claude': return withEnv(env, claudeIsolationEnv());
    case 'pi': return env;
    default: {
      const unhandled: never = harness;
      throw new Error(`Unsupported draft harness: ${String(unhandled)}`);
    }
  }
}

type IsolatedState = { additions: Record<string, string>; cleanup(): Promise<void> };

async function isolatedState(state: string, cwd: string): Promise<IsolatedState> {
  await mkdir(state, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(state, 'draft-chat-'));
  const tmp = join(root, 'tmp');
  await mkdir(tmp, { recursive: true, mode: 0o700 });
  const cache = nodeCompileCacheDir(state);
  await mkdir(cache, { recursive: true, mode: 0o700 });
  return {
    additions: { TMPDIR: tmp, PWD: cwd, NODE_COMPILE_CACHE: cache },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function obj(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function snippet(line: string): string {
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

function contentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string' && block.text !== '') texts.push(block.text);
  }
  return texts.length > 0 ? texts.join('\n') : undefined;
}

class OutputParser {
  readonly harness: CandidateHarness;
  mode: 'unknown' | 'json' | 'text' = 'unknown';
  textLines: string[] = [];
  turns: string[] = [];
  piMessageEnd: string | null = null;
  piTurnEnd: string | null = null;
  piAgentEnd: string | null = null;
  deltas = '';
  resultText = '';
  turnError: string | null = null;
  malformed: string | null = null;

  constructor(harness: CandidateHarness) {
    this.harness = harness;
  }

  feed(line: string): void {
    const trimmed = line.trim();
    if (trimmed === '') return;
    if (this.mode === 'unknown') this.mode = trimmed.startsWith('{') ? 'json' : 'text';
    if (this.mode === 'text') {
      this.textLines.push(line);
      return;
    }
    if (this.malformed !== null) return;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      this.malformed = snippet(trimmed);
      return;
    }
    if (!isObject(value)) {
      this.malformed = snippet(trimmed);
      return;
    }
    switch (this.harness) {
      case 'pi': this.feedPi(value); return;
      case 'claude': this.feedClaude(value); return;
      default: return;
    }
  }

  feedPi(value: Record<string, unknown>): void {
    const type = str(value.type);
    if (type === 'message_update') {
      const event = obj(value.assistantMessageEvent);
      if (str(event.type) === 'text_delta') this.deltas += str(event.delta);
      return;
    }
    if (type === 'message_end' || type === 'turn_end') {
      const message = obj(value.message);
      if (str(message.role) !== 'assistant') return;
      if (str(message.stopReason) === 'error') {
        this.turnError ??= str(message.errorMessage).trim() || 'harness reported stopReason=error';
      }
      const text = contentText(message.content);
      if (text !== undefined) {
        if (type === 'turn_end') this.piTurnEnd = text;
        else this.piMessageEnd = text;
      }
      return;
    }
    if (type === 'agent_end' && Array.isArray(value.messages)) {
      for (const raw of value.messages) {
        const message = obj(raw);
        if (str(message.role) !== 'assistant') continue;
        if (str(message.stopReason) === 'error') {
          this.turnError ??= str(message.errorMessage).trim() || 'harness reported stopReason=error';
        }
        const text = contentText(message.content);
        if (text !== undefined) this.piAgentEnd = text;
      }
    }
  }

  feedClaude(value: Record<string, unknown>): void {
    const type = str(value.type);
    if (type === 'assistant') {
      const error = value.error;
      if (typeof error === 'string' && error.trim() !== '') this.turnError ??= error.trim();
      else if (isObject(error) && str(error.message).trim() !== '') this.turnError ??= str(error.message).trim();
      const text = contentText(obj(value.message).content);
      if (text !== undefined && text.trim() !== '') this.turns.push(text);
      return;
    }
    if (type === 'stream_event') {
      const event = obj(value.event);
      const delta = obj(event.delta);
      if (str(event.type) === 'content_block_delta' && str(delta.type) === 'text_delta') this.deltas += str(delta.text);
      return;
    }
    if (type === 'result') {
      const subtype = str(value.subtype);
      const failed = value.is_error === true || (subtype !== '' && subtype !== 'success' && subtype.startsWith('error'));
      if (failed) {
        const errors = Array.isArray(value.errors)
          ? value.errors.filter((entry): entry is string => typeof entry === 'string') : [];
        this.turnError = str(value.result).trim() || errors.join('\n').trim() || subtype || 'harness reported an error result';
      } else if (str(value.result) !== '') {
        this.resultText = str(value.result);
      }
    }
  }

  text(): string {
    if (this.mode === 'text') return this.textLines.join('\n').trim();
    switch (this.harness) {
      case 'claude':
        if (this.resultText.trim() !== '') return this.resultText.trim();
        if (this.turns.length > 0) return this.turns.join('\n\n').trim();
        return this.deltas.trim();
      case 'pi': {
        const text = this.piTurnEnd ?? this.piMessageEnd ?? this.piAgentEnd;
        if (text !== null && text.trim() !== '') return text.trim();
        return this.deltas.trim();
      }
      default:
        return this.deltas.trim();
    }
  }

  error(): string | null {
    if (this.malformed !== null) return `malformed JSON output line: ${this.malformed}`;
    return this.turnError;
  }
}

function waitError(info: { code: number; signal: string }): string {
  if (info.signal !== '') return `signal: ${info.signal}`;
  return info.code === 0 ? '' : `exit status ${info.code}`;
}

function startFailure(bin: string, err: unknown): PfError {
  let cause: unknown = err;
  while (cause instanceof Error && (cause as NodeJS.ErrnoException).code === undefined && cause.cause !== undefined) cause = cause.cause;
  return new PfError('', `start ${bin}: ${startErrorText(bin, cause)}`, undefined, { cause: err });
}

async function runCandidate(request: DraftChatRequest, candidate: Candidate, bin: string,
  additions: Record<string, string>, timeoutMs: number): Promise<string> {
  const args = buildArgs(candidate, request.system);
  const env = buildEnv(candidate.harness, request.baseEnv, additions, request.variables);
  const parser = new OutputParser(candidate.harness);
  let overlong = false;
  let timedOut = false;
  let stopRequested = false;
  let derivation: Derivation<Stdio> | null = null;
  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    stopRequested = true;
    if (derivation !== null && stopping === null) {
      stopping = derivation.terminate(TerminateBoundMs).catch(() => undefined);
    }
    return stopping ?? Promise.resolve();
  };
  let d: Derivation<Stdio>;
  try {
    d = await startHarness({ bin, args, cwd: request.cwd, env }, child => attachOnce(child, request.prompt, line => parser.feed(line), {
      onOverlong: () => { overlong = true; void stop(); },
    }));
  } catch (err) {
    throw startFailure(bin, err);
  }
  derivation = d;
  if (stopRequested) void stop();
  const onAbort = (): void => { void stop(); };
  if (request.signal.aborted) void stop();
  else request.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; void stop(); }, timeoutMs);
  let info;
  try {
    info = await d.frames.exited;
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', onAbort);
  }
  if (stopRequested) await stop();
  request.signal.throwIfAborted();
  if (overlong) throw new Error(`output line exceeded ${MaxLineBytes} bytes`);
  if (timedOut) throw new Error(`timed out after ${timeoutMs}ms`);
  const parserError = parser.error();
  if (parserError !== null) throw new Error(parserError);
  const failed = waitError(info);
  if (failed !== '') {
    const stderr = info.stderrTail.trim();
    throw new Error(`${bin} failed: ${failed}${stderr ? `: ${stderr.slice(0, 2000)}` : ''}`);
  }
  const text = parser.text();
  if (text === '') throw new Error('empty response');
  return text;
}

export async function draftChat(request: DraftChatRequest): Promise<DraftChatResult> {
  request.signal.throwIfAborted();
  if (request.candidates.length === 0) {
    throw new PfError('', '草稿对话模型不可用：未配置模型候选（host.default_models 为空），请先在主机设置中配置模型。');
  }
  const timeoutMs = request.timeoutMs ?? DefaultTimeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new PfError('', '草稿对话模型不可用：timeoutMs 必须为正数。');
  const failures: string[] = [];
  let skippedDraftHarness = false;
  let isolated: IsolatedState | null = null;
  try {
    isolated = await isolatedState(request.state, request.cwd);
    for (const raw of request.candidates) {
      request.signal.throwIfAborted();
      const trimmed = raw.trim();
      const prefix = trimmed.includes(':') ? trimmed.slice(0, trimmed.indexOf(':')).trim() : '';
      if (prefix === antigravityId && !antigravityFacts.uses.draft) {
        failures.push(`${trimmed}（harness 不支持草稿对话）`);
        skippedDraftHarness = true;
        continue;
      }
      const read = readCandidate(raw);
      if (!read.ok) {
        failures.push(`${raw}（候选无效：${read.refusal}）`);
        continue;
      }
      const candidate: Candidate = { harness: read.harness, model: read.model, effort: read.effort };
      if (!harnessFacts[candidate.harness].uses.draft) {
        failures.push(`${candidateString(candidate)}（harness 不支持草稿对话）`);
        continue;
      }
      const label = candidateString(candidate);
      let bin: string | undefined;
      try {
        bin = request.executable(candidate.harness);
      } catch (err) {
        failures.push(`${label}（harness 不可用：${errorText(err)}）`);
        continue;
      }
      if (!bin) {
        failures.push(`${label}（${candidate.harness} 不可用）`);
        continue;
      }
      try {
        const text = await runCandidate(request, candidate, bin, isolated.additions, timeoutMs);
        request.signal.throwIfAborted();
        return { text, candidate: label };
      } catch (err) {
        if (request.signal.aborted) request.signal.throwIfAborted();
        if (err instanceof Error && err.name === 'AbortError') throw err;
        failures.push(`${label}（${errorText(err)}）`);
      }
    }
  } finally {
    if (isolated !== null) await isolated.cleanup();
  }
  const hint = skippedDraftHarness ? '草稿已保留，可直接手动编辑，或改用支持草稿对话的模型。' : '请检查主机默认模型配置与 harness 可用性。';
  throw new PfError('', `草稿对话模型不可用：${failures.join('；')}。${hint}`);
}
