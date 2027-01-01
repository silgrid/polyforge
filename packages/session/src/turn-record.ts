import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseEventSendId, RunsScope, readHandover, type FailReason, type Harness, type UsageStats } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import type { InputSource } from './adapters/types.ts';
import { timerIdFromSendId } from './agent-timers.ts';
import { classifyExitFacts } from './exit-cause.ts';
import type { Session } from './store.ts';

export type TurnEndHow = 'done' | 'failed' | 'stopped' | 'closed';
export type TurnUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type TurnStartRow = {
  turn: string;
  at: number;
  session: string;
  harness: Harness;
  openedBy: 'user' | 'letter' | 'workflow' | 'timer' | 'event' | 'own';
  agent?: string;
  project?: string;
  startedBy?: string;
  letter?: string;
  timer?: string;
  event?: string;
  step?: string;
  butler?: string;
  workflow?: string;
};
export type TurnEndRow = {
  turn: string;
  at: number;
  how: TurnEndHow;
  reason?: FailReason;
  model?: string;
  usage?: TurnUsage;
};
export type TurnLinkRow = {
  at: number;
  from: string;
  to: string;
};
export type TurnRecordOptions = {
  state: string;
  stepOf?(id: string): { hub: string; wi: string; run: string; step: string } | undefined;
  log?: (line: string) => void;
};

type TurnStartInput = { source?: InputSource; sendId?: string; text?: string; native?: boolean; edited?: boolean };
type TurnEndInput = { at: number; how: TurnEndHow; error?: string; resetsAt?: number; model?: string; usageReady?: Promise<void> };
type PendingTurn = { rebaseline: boolean; totals?: TurnUsage; model?: string };

const signinPattern = new RegExp(
  '(\\b401\\b|not logged in|login required|please (?:log ?in|sign ?in)|unauthori[sz]ed|' +
    'authentication(?:[_\\s-]?(?:failed|error|required))?|' +
    '(?:invalid|incorrect|missing)[\\s_-]?api[\\s_-]?key|no api key|' +
    '(?:invalid|expired)[\\s_-]?(?:token|credentials?|auth|session)|' +
    '未登录|没登录|没有登录|请先?登录|登录失效|登录已过期|重新登录|鉴权失败|认证失败|' +
    '无效的?(?:密钥|令牌|凭证)|(?:密钥|令牌|凭证)无效)',
  'iu',
);

const quotaPattern = new RegExp(
  '(\\b402\\b|payment required|\\bquota\\b|usage[\\s_-]?limit|spending[\\s_-]?limit|' +
    'credit[\\s_-]?(?:balance|limit)|insufficient[\\s_-]?(?:quota|balance|funds|credits?)|billing|' +
    '\\b\\d+[\\s-]?hours?[\\s_-]?limit\\b|\\b(?:daily|weekly|monthly)[\\s_-]?limit\\b|' +
    'hit your(?: \\w+){0,2} limit|out of (?:credits?|quota|usage)|' +
    '余额不足|欠费|(?:额度|配额|用量)[^，。；,.;\\n]{0,8}(?:用尽|用完|耗尽|不足|超出|超限|达到上限)|' +
    '(?:超出|超过|达到)了?(?:额度|配额|用量|上限))',
  'iu',
);

const timeoutPattern = /(\btimed?\s*out\b|\btimeout\b|\betimedout\b|\b504\b|超时)/iu;

export function classifyFailureReason(error?: string, resetsAt?: number) {
  if (resetsAt !== undefined) return 'quota' as const;
  if (!error) return 'other' as const;
  if (signinPattern.test(error)) return 'signin' as const;
  if (quotaPattern.test(error)) return 'quota' as const;
  if (classifyExitFacts({ stderrTail: '', lastErrors: [error], turnError: true }) === 'rate_limited') return 'rate' as const;
  if (timeoutPattern.test(error)) return 'timeout' as const;
  return 'other' as const;
}

function computeTurnUsage(baseline: TurnUsage | undefined, totals: TurnUsage | undefined): { usage?: TurnUsage; nextBaseline: TurnUsage | undefined } {
  if (!totals) return { nextBaseline: baseline };
  if (!baseline) return { nextBaseline: totals };
  const reset = totals.input < baseline.input
    || totals.output < baseline.output
    || totals.cacheRead < baseline.cacheRead
    || totals.cacheWrite < baseline.cacheWrite;
  const usage: TurnUsage = {
    input: reset ? totals.input : totals.input - baseline.input,
    output: reset ? totals.output : totals.output - baseline.output,
    cacheRead: reset ? totals.cacheRead : totals.cacheRead - baseline.cacheRead,
    cacheWrite: reset ? totals.cacheWrite : totals.cacheWrite - baseline.cacheWrite,
  };
  const nonZero = usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0;
  return { ...(nonZero ? { usage } : {}), nextBaseline: totals };
}

function resolveOpener(session: Pick<Session, 'dispatch'>, input?: TurnStartInput) {
  if (!input || input.native) return { openedBy: 'own' as const };
  if (input.sendId?.startsWith('go-on:') || (input.text !== undefined && readHandover(input.text))) {
    return { openedBy: 'own' as const };
  }
  const parsedEvent = parseEventSendId(input.sendId);
  if (parsedEvent) {
    return { openedBy: 'event' as const, event: parsedEvent.listenerId };
  }
  const source = input.source ?? 'user';
  if (source === 'agent') {
    return { openedBy: 'letter' as const, ...(input.sendId ? { letter: input.sendId } : {}) };
  }
  if (source === 'workflow-system' || session.dispatch === 'step') {
    return { openedBy: 'workflow' as const };
  }
  const timer = timerIdFromSendId(input.sendId);
  if (timer) {
    return { openedBy: 'timer' as const, timer };
  }
  return { openedBy: 'user' as const };
}

function appendTurnRecord(state: string, row: { at: number } & Record<string, unknown>, log: (line: string) => void): void {
  const dir = join(state, 'turns');
  const month = new Date(row.at).toISOString().slice(0, 7);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, `${month}.jsonl`), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch (error) {
    log(`turn-record: ${errorText(error)}\n`);
  }
}

export function recordTurnLink(
  state: string,
  from: string,
  to: string,
  at = Date.now(),
  log: (line: string) => void = line => { process.stderr.write(line); },
): void {
  appendTurnRecord(state, { at, from, to }, log);
}

export class TurnRecorder {
  private readonly options: TurnRecordOptions;
  private readonly session: Session;
  private readonly log: (line: string) => void;
  private baseline: TurnUsage | undefined;
  private readonly active = new Map<string, PendingTurn>();
  private readonly late = new Map<string, PendingTurn>();
  private tail: Promise<void> = Promise.resolve();

  constructor(options: TurnRecordOptions, session: Session) {
    this.options = options;
    this.session = session;
    this.log = options.log ?? (line => { process.stderr.write(line); });
    this.baseline = session.usageStats?.totals
      ?? (session.firstMessage !== undefined ? undefined : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  }

  start(token: string, at: number, input?: TurnStartInput): void {
    const opener = resolveOpener(this.session, input);
    const { butler } = this.session;
    const project = this.session.agent?.project ?? (butler && butler.cell !== RunsScope.hub ? `${butler.cell}/${butler.project}` : undefined);
    const found = this.session.dispatch === 'step' ? this.options.stepOf?.(this.session.id) : undefined;
    const step = found ? `${found.hub}/${found.wi}/${found.step}` : undefined;
    const row = {
      turn: token,
      at,
      session: this.session.id,
      harness: this.session.harness,
      ...(this.session.agent ? { agent: this.session.agent.id } : {}),
      ...(project ? { project } : {}),
      ...(this.session.startedBy ? { startedBy: this.session.startedBy } : {}),
      ...opener,
      ...(step ? { step } : {}),
      ...(butler ? { butler: `${butler.cell}/${butler.wi}` } : {}),
      ...(this.session.workflow ? { workflow: this.session.workflow.id } : {}),
    };
    this.active.set(token, { rebaseline: input?.edited === true });
    appendTurnRecord(this.options.state, row, this.log);
  }

  usage(token: string | undefined, stats: UsageStats): void {
    if (!token) return;
    const entry = this.active.get(token) ?? this.late.get(token);
    if (!entry) return;
    if (stats.totals) entry.totals = stats.totals;
    if (stats.model) entry.model = stats.model;
  }

  end(token: string, detail: TurnEndInput): void {
    const entry = this.active.get(token);
    if (!entry) return;
    this.active.delete(token);
    if (detail.usageReady) this.late.set(token, entry);
    const wait = detail.usageReady?.catch(() => undefined);
    this.tail = this.tail.then(() => wait).then(() => {
      this.late.delete(token);
      this.flushEnd(token, entry, detail);
    });
  }

  private flushEnd(token: string, entry: PendingTurn, detail: TurnEndInput): void {
    if (entry.rebaseline) this.baseline = undefined;
    const { usage, nextBaseline } = computeTurnUsage(this.baseline, entry.totals);
    this.baseline = nextBaseline;
    const model = entry.model ?? detail.model;
    const reason = detail.how === 'failed' ? classifyFailureReason(detail.error, detail.resetsAt) : undefined;
    const row = {
      turn: token,
      at: detail.at,
      how: detail.how,
      ...(reason ? { reason } : {}),
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {}),
    };
    appendTurnRecord(this.options.state, row, this.log);
  }
}
