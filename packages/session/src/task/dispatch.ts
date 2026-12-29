import { claudeIsolationEnv } from '@polyforge/contract/host';

import { realpath } from 'node:fs/promises';
import type { protocol } from '@polyforge/contract/host';
import { PfError, lookPath, startErrorText } from '@polyforge/kernel';
import { harnessFacts, isCandidateHarness, type CandidateHarness } from '@polyforge/contract';
import { useRefusal, type HarnessFactsTable } from '../harness/registry.ts';
import { candidateString, effortArgs, type Candidate } from '../harness/index.ts';
import { EnvScratchDir, EnvScratchRawDir } from '@polyforge/workspace';
import { attachOnce, type Stdio } from '../frame/index.ts';
import { AgyTaskTranslator, ClaudeTranslator, CodexTranslator, PiTranslator, StreamParser, supportsUsage, type Translator } from '../parse/index.ts';
import { claudeAccount, withClaudeSettings } from '../claude-account.ts';
import { codexArgs, codexStepHome } from '../codex-rpc.ts';
import { launchEnvironment } from '../driver.ts';
import { attachCodexOnce } from './codex.ts';
import { recordPage, type Row } from '../model/index.ts';
import {
  EnvNodeCompileCache, claudeIsolationArgs, claudeToolArgs, startHarness,
  withEnv, type Derivation, type HarnessCmd,
} from '../runtime/spawn/index.ts';
import { readClaudeSettingsEnv } from '@polyforge/settings/host';
import { contextUsage, ContextReader } from '../sessionjsonl/index.ts';
import { Tracker, fillDefaults, judgeTask, silenceFor, type Cause, type Defaults, type StepDead } from '../supervise/index.ts';
import { EnvTaskToken, type TokenIssuer } from '@polyforge/identity';

const harnessClaude = 'claude';
const harnessPi = 'pi';
const harnessAntigravity = 'antigravity';
const harnessCodex = 'codex';
const sessionOnlyTaskProtocols = new Set(['acp']);

export function taskProtocolRefusal(harness: string): string | undefined {
  return sessionOnlyTaskProtocols.has(harness) ? `task does not support ${harness}: ACP session decoding is not reused for tasks` : undefined;
}

type TaskHarness = CandidateHarness | typeof harnessAntigravity;
function taskHarness(name: string): TaskHarness {
  const id = name === '' ? harnessPi : name;
  const refusal = taskProtocolRefusal(id);
  if (refusal) throw new PfError('', refusal);
  if (id === harnessAntigravity) return id;
  if (!isCandidateHarness(id)) throw new PfError('', `Unsupported task harness: ${name}`);
  return id;
}

const terminateBoundMs = 5_000;

export interface RunSpec {
  candidate: Candidate;
  prompt: string;
  maxTokens: number;
  workDir: string;
  taskID: string;
  attempt: number;
  scratchTaskDir: string;
  scratchRawDir: string;
  limits: Defaults;
  onContext?: ((u: protocol.ContextUsage | null) => void) | null;
}

export interface RunExitFacts {
  exitCode: number;
  signal: string;
  stderrTail: string;
  lastErrors: string[];
  turnError: boolean;
  turnOK: boolean;
}

export class RunFailure extends PfError {
  readonly failureCause: string;

  constructor(message: string, failureCause: string) {
    super('', message);
    this.name = 'RunFailure';
    this.failureCause = failureCause;
  }
}

export class StuckError extends PfError {
  readonly stuckCause: Cause;
  readonly evidence: string;

  constructor(cause: Cause, evidence: string) {
    super('', `judged stuck (${cause}): ${evidence}`);
    this.name = 'StuckError';
    this.stuckCause = cause;
    this.evidence = evidence;
  }
}

export interface RunResult {
  report: string;
  tokens: number;
  tokenCapped: boolean;
}

export interface RunOutcome {
  rows?: Row[];
  result: RunResult;
  err: Error | null;
}

export interface Runner {
  run(signal: AbortSignal, spec: RunSpec, progress?: ((tokens: number) => void) | null): Promise<RunOutcome>;
}

export const TaskClaudeTools = 'Read,Glob,Grep,Bash,WebSearch,WebFetch';
export const TaskPiTools = 'read,grep,find,ls,bash';

export async function resolveBin(bin: string, path: string = process.env.PATH ?? ''): Promise<string> {
  if (bin === '') return bin;
  const found = await lookPath(bin, path);
  if (found !== null) bin = found;
  return realpath(bin).catch(() => bin);
}

export interface ExecRunnerOptions {
  piBin: string;
  facts?: HarnessFactsTable;
  claudeBin?: (() => string) | null;
  agyBin?: (() => string) | null;
  codexBin?: (() => string) | null;
  claudeConfigDir: string;
  state: string;
  piAgentDir: string;
  daemonID: string;
  socketPath: string;
  hub: string;
  tokens: TokenIssuer;
  envSecrets?: (() => readonly string[]) | null;
  nodeCompileCacheDir?: string;
  baseEnv?: (() => Readonly<Record<string, string | undefined>>) | null;
  piEnv?: (() => Readonly<Record<string, string>>) | null;
  workspaceRoots?: (() => readonly string[]) | null;
  classify?: ((f: RunExitFacts) => string) | null;
}

const noResult = (): RunResult => ({ report: '', tokens: 0, tokenCapped: false });

function startError(bin: string, err: unknown): PfError {
  let cause: unknown = err;
  while (cause instanceof Error && cause.cause !== undefined && (cause as NodeJS.ErrnoException).code === undefined) cause = cause.cause;
  return new PfError('', startErrorText(bin, cause), undefined, { cause: err });
}

function waitError(info: { code: number; signal: string }): string {
  if (info.signal !== '') return `signal: ${info.signal}`;
  return info.code === 0 ? '' : `exit status ${info.code}`;
}

export class ExecRunner implements Runner {
  readonly options: ExecRunnerOptions;

  constructor(options: ExecRunnerOptions) {
    this.options = options;
  }

  #base(): Readonly<Record<string, string | undefined>> {
    return this.options.baseEnv?.() ?? process.env;
  }

  bin(h: string): Promise<string> {
    const path = this.#base().PATH ?? '';
    const id = taskHarness(h);
    switch (id) {
      case harnessClaude: {
        const b = this.options.claudeBin?.() ?? '';
        return resolveBin(b !== '' ? b : harnessClaude, path);
      }
      case harnessPi:
        return resolveBin(this.options.piBin !== '' ? this.options.piBin : harnessPi, path);
      case harnessAntigravity: {
        const b = this.options.agyBin?.() ?? '';
        return resolveBin(b !== '' ? b : 'agy', path);
      }
      case harnessCodex: {
        const b = this.options.codexBin?.() ?? '';
        return resolveBin(b !== '' ? b : harnessCodex, path);
      }
      default: {
        const unhandled: never = id;
        return Promise.reject(new PfError('', `Unsupported task harness: ${String(unhandled)}`));
      }
    }
  }

  async innerArgv(c: Candidate): Promise<string[]> {
    const h = taskHarness(c.harness);
    const bin = await this.bin(h);
    if (h === harnessClaude) await readClaudeSettingsEnv(this.options.claudeConfigDir);
    return [bin, ...taskArgs(c)];
  }

  async command(spec: RunSpec, dispatchSecret: string): Promise<HarnessCmd> {
    const [bin, ...args] = await this.innerArgv(spec.candidate);
    const o = this.options;
    const additions: Record<string, string> = { PF_TASK_ID: spec.taskID, PF_DAEMON_ID: o.daemonID };
    if (o.socketPath !== '') additions.PF_DAEMON_SOCKET = o.socketPath;
    if (o.piAgentDir !== '') additions.PI_CODING_AGENT_DIR = o.piAgentDir;
    if (spec.scratchTaskDir !== '') additions[EnvScratchDir] = spec.scratchTaskDir;
    if (spec.scratchRawDir !== '') additions[EnvScratchRawDir] = spec.scratchRawDir;
    additions[EnvTaskToken] = dispatchSecret;
    if (o.nodeCompileCacheDir) additions[EnvNodeCompileCache] = o.nodeCompileCacheDir;
    if (o.workspaceRoots) additions.PF_STATION_WORKSPACES = JSON.stringify(o.workspaceRoots());
    const env = taskEnvironment(spec.candidate, this.#base(), additions, o.envSecrets?.(),
      taskHarness(spec.candidate.harness) === harnessPi ? o.piEnv?.() : undefined);
    return onAccountInUse(spec.candidate.harness, o.state, { bin: bin!, args, cwd: spec.workDir, env });
  }

  async run(signal: AbortSignal, spec: RunSpec, progress?: ((tokens: number) => void) | null): Promise<RunOutcome> {
    const c = spec.candidate;
    const raw = c.harness === '' ? harnessPi : c.harness;
    const sessionRefusal = taskProtocolRefusal(raw);
    if (sessionRefusal) return { result: noResult(), err: new PfError('', sessionRefusal) };
    const facts = this.options.facts ?? harnessFacts;
    const known = typeof raw === 'string' && Object.hasOwn(facts, raw);
    if (!known || !supportsUsage(raw, facts)) {
      return { result: noResult(), err: new PfError('', `candidate ${candidateString(c)} cannot report token usage, so a task cannot start on it`) };
    }
    const taskRefusal = useRefusal(raw, 'task', facts);
    if (taskRefusal) {
      return { result: noResult(), err: new PfError('', `candidate ${candidateString(c)}: ${taskRefusal}`) };
    }
    if (signal.aborted) return { result: noResult(), err: new PfError('', 'context canceled') };
    const o = this.options;
    const dispatchSecret = o.tokens.mint({ cell: o.hub, wi: '', step: spec.taskID, round: 0, spawnN: spec.attempt, kind: 'task' });
    try {
      const cmd = await this.command(spec, dispatchSecret);
      return await runTask(signal, spec, cmd, progress, o.classify);
    } catch (err) {
      return { result: noResult(), err: err instanceof Error ? err : new Error(String(err)) };
    } finally {
      o.tokens.revokeDispatch('', spec.taskID, spec.attempt);
    }
  }
}

export function taskArgs(c: Candidate): string[] {
  const model = c.model ? ['--model', c.model] : [];
  const effort = effortArgs(c) ?? [];
  const id = taskHarness(c.harness);
  switch (id) {
    case harnessClaude:
      return ['-p', ...claudeIsolationArgs(), '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
        '--include-partial-messages', ...model, ...effort, ...claudeToolArgs(TaskClaudeTools)];
    case harnessPi:
      return ['-p', '--mode', 'json', '--no-session', '--tools', TaskPiTools, ...model, ...effort];
    case harnessAntigravity:
      return ['--input-format', 'stream-json', '--output-format', 'stream-json', ...model, '--no-server', '--disable-slash-commands'];
    case harnessCodex: return codexArgs({ network: 'open' });
    default: {
      const unhandled: never = id;
      throw new PfError('', `Unsupported task harness: ${String(unhandled)}`);
    }
  }
}

export function taskEnvironment(c: Candidate, base: NodeJS.ProcessEnv, env: Readonly<Record<string, string>>,
  secrets?: readonly string[], variables?: Readonly<Record<string, string>>) {
  const harness = taskHarness(c.harness);
  const configDir = base.POLYFORGE_CONFIG_DIR;
  const additions = { ...(configDir ? { POLYFORGE_CONFIG_DIR: configDir } : {}), ...env };
  const filtered = launchEnvironment(harness, { kind: 'task', env: additions, secrets }, base, variables);
  switch (harness) {
    case harnessClaude: return withEnv(filtered, claudeIsolationEnv());
    case harnessPi: return filtered;
    case harnessAntigravity: return filtered;
    case harnessCodex: return filtered;
    default: {
      const unhandled: never = harness;
      throw new PfError('', `Unsupported task harness: ${String(unhandled)}`);
    }
  }
}

export async function onAccountInUse(harness: string, state: string, cmd: HarnessCmd): Promise<HarnessCmd> {
  if (harness === harnessCodex) return { ...cmd, env: { ...cmd.env, CODEX_HOME: await codexStepHome(state) } };
  if (harness !== harnessClaude) return cmd;
  const { env, settings } = claudeAccount(state);
  return { ...cmd, args: withClaudeSettings(cmd.args, settings), env: { ...cmd.env, ...env } };
}

type Attempt = Pick<RunSpec, 'candidate' | 'prompt' | 'maxTokens' | 'taskID' | 'limits' | 'onContext'>;

export async function runTask(signal: AbortSignal, spec: Attempt, cmd: HarnessCmd,
  progress?: ((tokens: number) => void) | null, classify?: ExecRunnerOptions['classify']): Promise<RunOutcome> {
    const c = spec.candidate;
    const h = taskHarness(c.harness);
    const parser = new StreamParser(h);
    const contexts = new ContextReader(h);
    const limits = fillDefaults(spec.limits);
    const tracker = new Tracker(1);
    let translator: Translator;
    switch (h) {
      case harnessClaude: translator = new ClaudeTranslator(tracker); break;
      case harnessPi: translator = new PiTranslator(tracker); break;
      case harnessAntigravity: translator = new AgyTaskTranslator(tracker); break;
      case harnessCodex: translator = new CodexTranslator(tracker); break;
      default: {
        const unhandled: never = h;
        throw new PfError('', `Unsupported task harness: ${String(unhandled)}`);
      }
    }
    const silenceMs = silenceFor(limits, translator.granularity());
    tracker.begin({
      kind: 'step_started', step: 'task', spawnN: 1, model: c.model, harness: h, startedAt: new Date(),
      thresholds: { silenceMs, toolMs: limits.toolMs },
    });
    let capped = false;
    let verdict: StepDead | null = null;
    let d: Derivation<Stdio> | null = null;
    let killRequested = false;
    const kill = (): void => {
      if (d === null) killRequested = true;
      else void d.terminate(terminateBoundMs).catch(() => {});
    };
    const onLine = (line: string): void => {
      parser.feed(line);
      translator.feed(line);
      const context = contexts.feed(line);
      if (context !== null && spec.onContext) {
        spec.onContext(contextUsage(context, tracker.snapshot().contextWindows));
      }
      progress?.(parser.tokens());
      if (!capped && spec.maxTokens > 0 && parser.tokens() >= spec.maxTokens) {
        capped = true;
        kill();
      }
    };
    const input = h === harnessAntigravity
      ? `${JSON.stringify({ event: 'user', message: { content: spec.prompt } })}\n` : spec.prompt;
    try {
      d = await startHarness(cmd, child => h === harnessCodex
        ? attachCodexOnce(child, { prompt: spec.prompt, model: c.model, effort: c.effort, cwd: cmd.cwd }, onLine)
        : attachOnce(child, input, onLine));
    } catch (err) {
      return { result: noResult(), err: startError(cmd.bin, err) };
    }
    if (killRequested) kill();
    signal.addEventListener('abort', kill, { once: true });
    if (signal.aborted) kill();
    const tickMs = Math.min(1_000, Math.max(50, silenceMs / 4));
    const judge = setInterval(() => {
      const now = new Date();
      const v = judgeTask(tracker.snapshot(), now);
      if (v === null) return;
      verdict = v;
      clearInterval(judge);
      kill();
    }, tickMs);
    let info;
    try {
      info = await d.frames.exited;
    } finally {
      clearInterval(judge);
      signal.removeEventListener('abort', kill);
    }
    const res: RunResult = { report: parser.text(), tokens: parser.tokens(), tokenCapped: capped };
    const { rows } = recordPage({
      messages: [{ role: 'user', content: [{ type: 'text', text: spec.prompt }] },
        { role: 'assistant', content: [{ type: 'text', text: res.report }] }],
      entryIds: ['prompt', 'report'], hasMore: false,
    });
    if (!capped && !signal.aborted && verdict !== null) {
      const v: StepDead = verdict;
      return { result: res, rows, err: new StuckError(v.cause, v.evidence) };
    }
    if (capped || signal.aborted) return { result: res, rows, err: null };
    const werr = waitError(info);
    let failed = '';
    if (werr !== '') {
      const detail = info.stderrTail;
      failed = detail !== '' ? `${cmd.bin} failed: ${werr}: ${detail}` : `${cmd.bin} failed: ${werr}`;
    } else if (parser.error() !== '') {
      failed = `${cmd.bin} failed: ${parser.error()}`;
    } else if (res.tokens === 0) {
      failed = `${candidateString(c)} reported no token usage, so the task cannot be measured`;
    }
    if (failed === '') return { result: res, rows, err: null };
    const snap = tracker.snapshot();
    const cause = classify
      ? classify({
        exitCode: info.code, signal: info.signal, stderrTail: info.stderrTail, lastErrors: [snap.exit?.lastError ?? '', snap.lastError],
        turnError: snap.turnError, turnOK: snap.turnEnded && !snap.turnError,
      })
      : '';
    return { result: res, rows, err: new RunFailure(failed, cause) };
}
