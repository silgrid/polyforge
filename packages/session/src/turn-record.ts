import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { RunsScope, readHandover, type Harness, type UsageStats } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import type { InputSource } from './adapters/types.ts';
import { classifyExitFacts } from './exit-cause.ts';
import type { Session } from './store.ts';

export type TurnOpener = 'user' | 'letter' | 'workflow' | 'own';
export type TurnEndHow = 'done' | 'failed' | 'stopped' | 'closed';
export type TurnFailureReason = 'quota' | 'signin' | 'rate' | 'timeout' | 'other';
export type TurnUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };

export type TurnStartRecord = {
  turn: string;
  at: number;
  session: string;
  harness: Harness;
  agent?: string;
  project?: string;
  startedBy?: string;
  openedBy: TurnOpener;
  letter?: string;
  step?: string;
  butler?: string;
  workflow?: string;
};

export type TurnEndRecord = {
  turn: string;
  at: number;
  how: TurnEndHow;
  reason?: TurnFailureReason;
  model?: string;
  usage?: TurnUsage;
};

export type TurnRecord = TurnStartRecord | TurnEndRecord;

export type StepLookup = (id: string) => { hub: string; wi: string; run: string; step: string } | undefined;

export type TurnRecordOptions = {
  state: string;
  stepOf?: StepLookup;
  log?: (line: string) => void;
};

export type TurnStartInput = {
  source?: InputSource;
  sendId?: string;
  text?: string;
  native?: boolean;
  edited?: boolean;
};

export type TurnEndInput = {
  at: number;
  how: TurnEndHow;
  error?: string;
  resetsAt?: number;
  model?: string;
  usageReady?: Promise<void>;
};

type PendingTurn = {
  token: string;
  rebaseline: boolean;
  totals?: TurnUsage;
  model?: string;
  ending?: boolean;
  end?: TurnEndInput;
};

const signinPattern = new RegExp(
  '(\\b401\\b|not logged in|login required|please (?:log ?in|sign ?in)|unauthori[sz]ed|' +
    'authentication(?:[_\\s-]?(?:failed|error|required))?|' +
    '(?:invalid|incorrect|missing)[\\s_-]?api[\\s_-]?key|no api key|' +
    '(?:invalid|expired)[\\s_-]?(?:token|credentials?|auth|session)|' +
    '未登录|没登录|没有登录|请登录|登录失效|登录已过期|重新登录|鉴权失败|认证失败|' +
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

function zeroTotals(): TurnUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function copyTotals(totals: TurnUsage): TurnUsage {
  return {
    input: totals.input,
    output: totals.output,
    cacheRead: totals.cacheRead,
    cacheWrite: totals.cacheWrite,
  };
}

function hasUsage(usage: TurnUsage): boolean {
  return usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0;
}

export function turnRecordPath(state: string, at: number): string {
  const month = new Date(at).toISOString().slice(0, 7);
  return join(state, 'turns', `${month}.jsonl`);
}

export function classifyFailureReason(error?: string, resetsAt?: number): TurnFailureReason {
  if (typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0) return 'quota';
  if (!error) return 'other';
  if (signinPattern.test(error)) return 'signin';
  if (quotaPattern.test(error)) return 'quota';
  if (classifyExitFacts({ stderrTail: '', lastErrors: [error], turnError: true }) === 'rate_limited') return 'rate';
  if (timeoutPattern.test(error)) return 'timeout';
  return 'other';
}

export function computeTurnUsage(
  baseline: TurnUsage | undefined,
  totals: TurnUsage | undefined,
): { usage?: TurnUsage; nextBaseline: TurnUsage | undefined } {
  if (!totals) return { nextBaseline: baseline };
  if (!baseline) return { nextBaseline: copyTotals(totals) };
  const decreased =
    totals.input < baseline.input ||
    totals.output < baseline.output ||
    totals.cacheRead < baseline.cacheRead ||
    totals.cacheWrite < baseline.cacheWrite;
  if (decreased) {
    const next = copyTotals(totals);
    return { ...(hasUsage(next) ? { usage: next } : {}), nextBaseline: next };
  }
  const delta: TurnUsage = {
    input: totals.input - baseline.input,
    output: totals.output - baseline.output,
    cacheRead: totals.cacheRead - baseline.cacheRead,
    cacheWrite: totals.cacheWrite - baseline.cacheWrite,
  };
  return { ...(hasUsage(delta) ? { usage: delta } : {}), nextBaseline: copyTotals(totals) };
}

export function resolveOpener(
  session: Pick<Session, 'dispatch'>,
  input?: TurnStartInput,
): { openedBy: TurnOpener; letter?: string } {
  if (!input || input.native) return { openedBy: 'own' };
  if (input.sendId?.startsWith('go-on:') || (input.text !== undefined && readHandover(input.text))) {
    return { openedBy: 'own' };
  }
  const source = input.source ?? 'user';
  if (source === 'agent') {
    return { openedBy: 'letter', ...(input.sendId ? { letter: input.sendId } : {}) };
  }
  if (source === 'workflow-system' || session.dispatch === 'step') {
    return { openedBy: 'workflow' };
  }
  return { openedBy: 'user' };
}

function appendTurnRecord(state: string, row: TurnRecord, log: (line: string) => void): void {
  const dir = join(state, 'turns');
  const file = turnRecordPath(state, row.at);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch (error) {
    log(`turn-record: ${errorText(error)}\n`);
  }
}

export class TurnRecorder {
  private readonly options: TurnRecordOptions;
  private readonly session: Session;
  private readonly log: (line: string) => void;
  private baseline: TurnUsage | undefined;
  private readonly entries = new Map<string, PendingTurn>();
  private tail?: Promise<void>;

  constructor(options: TurnRecordOptions, session: Session, hasHistory: boolean) {
    this.options = options;
    this.session = session;
    this.log = options.log ?? (line => { process.stderr.write(line); });
    const saved = session.usageStats?.totals;
    this.baseline = saved ? copyTotals(saved) : hasHistory ? undefined : zeroTotals();
  }

  start(token: string, at: number, input?: TurnStartInput): void {
    const opener = resolveOpener(this.session, input);
    const project = this.projectOf();
    const step = this.stepOf();
    const butler = this.session.butler ? `${this.session.butler.cell}/${this.session.butler.wi}` : undefined;
    const row: TurnStartRecord = {
      turn: token,
      at,
      session: this.session.id,
      harness: this.session.harness,
      ...(this.session.agent ? { agent: this.session.agent.id } : {}),
      ...(project ? { project } : {}),
      ...(this.session.startedBy ? { startedBy: this.session.startedBy } : {}),
      openedBy: opener.openedBy,
      ...(opener.letter ? { letter: opener.letter } : {}),
      ...(step ? { step } : {}),
      ...(butler ? { butler } : {}),
      ...(this.session.workflow ? { workflow: this.session.workflow.id } : {}),
    };
    this.entries.set(token, { token, rebaseline: input?.edited === true });
    appendTurnRecord(this.options.state, row, this.log);
  }

  usage(token: string | undefined, stats: UsageStats): void {
    if (!token) return;
    const entry = this.entries.get(token);
    if (!entry) return;
    if (stats.totals) entry.totals = copyTotals(stats.totals);
    if (stats.model) entry.model = stats.model;
  }

  end(token: string, detail: TurnEndInput): void {
    const entry = this.entries.get(token);
    if (!entry || entry.ending) return;
    entry.ending = true;
    entry.end = detail;
    if (!detail.usageReady && !this.tail) {
      this.entries.delete(token);
      this.flushEnd(entry);
      return;
    }
    const prev = this.tail ?? Promise.resolve();
    const wait = detail.usageReady ? detail.usageReady.catch(() => undefined) : Promise.resolve();
    const done = prev.then(() => wait).then(() => {
      this.entries.delete(token);
      this.flushEnd(entry);
    });
    const tracked = done.finally(() => {
      if (this.tail === tracked) this.tail = undefined;
    });
    this.tail = tracked;
  }

  private flushEnd(entry: PendingTurn): void {
    const end = entry.end!;
    if (entry.rebaseline) this.baseline = undefined;
    const { usage, nextBaseline } = computeTurnUsage(this.baseline, entry.totals);
    this.baseline = nextBaseline;
    const model = entry.model ?? end.model;
    const reason = end.how === 'failed' ? classifyFailureReason(end.error, end.resetsAt) : undefined;
    const row: TurnEndRecord = {
      turn: entry.token,
      at: end.at,
      how: end.how,
      ...(reason ? { reason } : {}),
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {}),
    };
    appendTurnRecord(this.options.state, row, this.log);
  }

  private projectOf(): string | undefined {
    if (this.session.agent?.project) return this.session.agent.project;
    const { butler } = this.session;
    if (butler && butler.cell !== RunsScope.hub) return `${butler.cell}/${butler.project}`;
    return undefined;
  }

  private stepOf(): string | undefined {
    if (this.session.dispatch !== 'step') return undefined;
    const found = this.options.stepOf?.(this.session.id);
    return found ? `${found.hub}/${found.wi}/${found.step}` : undefined;
  }
}
