// Pure functions, so the settings' unit tests drive them.
import { NATIVE_CHECK_ORDER } from '../../shared/native-remote-bridge.ts';
import type { NativeBusyOp, NativeCheck, NativeCheckMode, NativeCheckStatus, NativePrepareProgress, NativePrepareStep, NativeProgress } from '../../shared/native-remote.ts';
export type Outcome = 'committed' | 'rolled-back' | 'failed';
export function outcomeOf(progress: Pick<NativeProgress, 'status'> | null): Outcome | undefined {
  return progress && ['committed', 'rolled-back', 'failed'].includes(progress.status) ? progress.status as Outcome : undefined;
}

/** `onBusy`: whether another client's operation is polled too. */
export function pollsItself(progress: Pick<NativeProgress, 'status' | 'busy'>, onBusy: 'follow' | 'wait'): boolean {
  if (outcomeOf(progress) || progress.status === 'stuck') return false;
  return progress.busy ? onBusy === 'follow' : progress.status !== 'blocked';
}

/** 0 连接 1 检查 2 安装 3 完成。 */
export function installStageOf(input: {
  connected: boolean;
  events: readonly { step: string; ev: string }[];
  done?: Outcome;
}): 0 | 1 | 2 | 3 {
  if (!input.connected) return 0;
  if (input.done === 'committed') return 3;
  const last = input.events.at(-1);
  // claim 及之后（含 undo-*/cancel）才算进入安装。
  return !last || last.step === 'preflight' ? 1 : 2;
}

export type WizardScreen = 'connect' | 'connect-existing' | 'checks' | 'install' | 'done';
export type WizardFlow = 'install' | 'connect';
export type WizardPending = 'connecting' | 'checking' | 'installing' | 'upgrading' | 'opening';

export type CheckRow = { id: string; state: 'checking' | NativeCheckStatus | 'unfinished'; message?: string };

export function checkRowsStart(ids: readonly string[]): CheckRow[] {
  return ids.map(id => ({ id, state: 'checking' }));
}
export function checkRowsItem(rows: readonly CheckRow[], mode: NativeCheckMode, item: NativeCheck): CheckRow[] {
  const next: CheckRow = { id: item.id, state: item.status, message: item.message };
  if (rows.some(row => row.id === item.id)) return rows.map(row => row.id === item.id ? next : row);
  const order = NATIVE_CHECK_ORDER[mode], at = order.indexOf(item.id);
  if (at < 0) return [...rows, next];
  const insertAt = rows.findIndex(row => order.indexOf(row.id) > at);
  return insertAt < 0 ? [...rows, next] : [...rows.slice(0, insertAt), next, ...rows.slice(insertAt)];
}
export function checkRowsAlign(checks: readonly NativeCheck[]): CheckRow[] {
  return checks.map(row => ({ id: row.id, state: row.status, message: row.message }));
}
export function checkRowsUnfinished(rows: readonly CheckRow[]): CheckRow[] {
  return rows.map(row => row.state === 'checking' ? { id: row.id, state: 'unfinished' as const }
    : { id: row.id, state: row.state, ...(row.message !== undefined && { message: row.message }) });
}

/** An operation shows whether it is this visit's own or another client's busy or interruption card. An expired record is treated
 * as no operation. */
export function wizardScreenOf(input: {
  connected: boolean;
  opened: boolean;
  progress: {
    status: 'waiting' | 'running' | 'committed' | 'rolled-back' | 'failed' | 'stuck' | 'blocked' | 'expired';
    busy?: unknown;
    op?: { id: string; kind: string; to?: string };
    events?: readonly unknown[];
  } | null;
  /** Undefined before the start event and the answered preflight. */
  checkMode?: 'install' | 'connect';
  /** An upgrade of the installed host was started from the connection screen. */
  upgrading?: boolean;
  /** The operation this visit started or adopted. */
  adopted?: string;
  /** The install/upgrade was clicked and its preparation is still before the first hostop poll. */
  preparing?: boolean;
}): WizardScreen {
  if (!input.connected) return 'connect';
  const { progress } = input;
  if (progress?.busy !== undefined) return 'install';
  if (progress && ['waiting', 'running', 'stuck'].includes(progress.status)) return 'install';
  if (input.preparing === true) return 'install';
  const op = progress?.op;
  const ownInstall = op !== undefined && (op.kind === 'install' || op.kind === 'upgrade') && op.id === input.adopted;
  if (input.opened) return 'done';
  if (ownInstall) return progress?.status === 'committed' ? 'done' : 'install';
  if (progress?.status === 'expired') return input.checkMode === 'connect' ? 'connect-existing' : 'checks';
  if (input.checkMode === 'connect' && !input.upgrading) return 'connect-existing';
  return 'checks';
}

/** `pending` moves the bar before any reply. */
export function wizardStepBar(input: { screen: WizardScreen; flow: WizardFlow; error?: boolean; pending?: WizardPending }):
  { at: 0 | 1 | 2 | 3; variant: WizardFlow; error?: boolean } {
  const { screen, flow, pending } = input;
  let at: 0 | 1 | 2 | 3 = screen === 'connect' ? 0 : screen === 'checks' || screen === 'connect-existing' ? 1
    : screen === 'install' ? 2 : 3;
  let variant: WizardFlow = flow;
  if (pending === 'connecting' || pending === 'checking') {
    if (screen === 'connect') at = 1;
  } else if (pending === 'installing' || pending === 'upgrading') {
    at = 2; variant = 'install';
  } else if (pending === 'opening' && flow === 'connect') {
    at = 2;
  }
  const error = pending !== undefined ? undefined : input.error === true ? true : undefined;
  return { at, variant, ...(error !== undefined && { error }) };
}

/** `checking` until the preflight arrives; `old` is a confirmed foreign version. */
export function interruptedVersion(progress: { op?: { kind: string; to?: string } },
  check: { installed?: string; versions?: readonly { version: string }[] } | undefined): 'known' | 'old' | 'checking' {
  if (!check) return 'checking';
  const to = progress.op?.to;
  return to !== undefined && (to === check.installed || (check.versions ?? []).some(item => item.version === to)) ? 'known' : 'old';
}

/** An install record to show as the interruption card: its target version is unknown, or confirmed not this session's. */
export function legacyInterrupted(progress: {
  status: string;
  busy?: unknown;
  op?: { id: string; kind: string; to?: string };
  events?: readonly { step: string; ev: string; detail?: string; code?: string; t?: string; attempt?: number }[];
} | null | undefined, check: { installed?: string; versions?: readonly { version: string }[] } | undefined): NativeBusyOp | undefined {
  if (!progress || progress.busy !== undefined || !progress.op || progress.op.kind !== 'install' ||
      !['waiting', 'running', 'stuck'].includes(progress.status)) return;
  if (interruptedVersion(progress, check) === 'known') return;
  const to = progress.op.to;
  const events = progress.events ?? [];
  const last = events.at(-1);
  return { kind: 'install', client: 'desktop', startedAt: events[0]?.t ?? '', step: last?.step ?? 'claim',
    phase: 'stuck', ...(to !== undefined && { to }), id: progress.op.id, attempt: last?.attempt ?? 1, pid: 0,
    ...(to !== undefined && { release: to }), events: events.map(event => ({ ...event })) };
}

/** Counted from the later of the attempt's start and the click. */
export function installElapsedSeconds(input: {
  progress: { status: string; op?: { id: string; kind: string; to?: string };
    events: readonly { step: string; ev: string; t?: string; attempt?: number }[] };
  ownOpId?: string;
  ownSince: number;
  now: number;
}): number | undefined {
  const { progress } = input;
  if (!input.ownOpId || progress.op?.id !== input.ownOpId || !['waiting', 'running'].includes(progress.status)) return;
  const attempt = progress.events.at(-1)?.attempt;
  const events = attempt === undefined ? progress.events : progress.events.filter(event => event.attempt === attempt);
  const first = events.find(event => event.t !== undefined)?.t;
  const parsed = first !== undefined ? Date.parse(first) : NaN;
  const startedAt = Number.isFinite(parsed) ? parsed : input.ownSince;
  return Math.max(0, Math.round((input.now - Math.max(startedAt, input.ownSince)) / 1000));
}

export const PREPARE_STEPS: readonly NativePrepareStep[] = ['recheck', 'download', 'verify', 'unpack'];
export type PrepareRow = { step: NativePrepareStep; state: 'pending' | 'current' | 'done' | 'fail'; code?: string };

export function prepareRowsStart(): PrepareRow[] {
  return PREPARE_STEPS.map((step, index) => ({ step, state: index === 0 ? 'current' as const : 'pending' as const }));
}

/** A done step hands the marker to the next pending one. */
export function applyPrepareEvent(rows: readonly PrepareRow[], event: NativePrepareProgress): PrepareRow[] {
  const base = rows.length ? [...rows] : prepareRowsStart();
  const at = PREPARE_STEPS.indexOf(event.step);
  if (at < 0) return base;
  if (event.state === 'fail') {
    return base.map((row, index) => index < at && row.state !== 'fail' ? { step: row.step, state: 'done' as const }
      : index === at ? { step: row.step, state: 'fail' as const, ...(event.code !== undefined && { code: event.code }) } : row);
  }
  if (event.state === 'running') {
    return base.map((row, index) => index < at && row.state !== 'fail' ? { step: row.step, state: 'done' as const }
      : index === at ? { step: row.step, state: 'current' as const } : row);
  }
  return base.map((row, index) => index === at ? { step: row.step, state: 'done' as const }
    : index === at + 1 && row.state === 'pending' ? { step: row.step, state: 'current' as const } : row);
}

/** For a request that ends without a fail event of its own. */
export function failPrepareRow(rows: readonly PrepareRow[], code?: string): PrepareRow[] {
  const base = rows.length ? [...rows] : prepareRowsStart();
  if (base.some(row => row.state === 'fail')) return base;
  const at = base.findIndex(row => row.state === 'current');
  const index = at >= 0 ? at : base.findIndex(row => row.state === 'pending');
  if (index < 0) return base;
  return base.map((row, i) => i < index ? row.state === 'done' ? row : { step: row.step, state: 'done' as const }
    : i === index ? { step: row.step, state: 'fail' as const, ...(code !== undefined && { code }) } : row);
}

export type InstallStepRow = { step: string; state: 'done' | 'current' | 'fail'; code?: string; at?: string };

/** The last attempt only: an earlier attempt's failure must not outlive a resume. Each step appears once, in the order first
 * reached; a terminal outcome leaves no row running. */
export function installStepRows(events: readonly { step: string; ev: string; code?: string; t?: string; attempt?: number }[],
  done?: Outcome): InstallStepRow[] {
  const attempt = events.at(-1)?.attempt;
  const latest = attempt === undefined ? events : events.filter(event => event.attempt === attempt);
  const rows = new Map<string, InstallStepRow>();
  for (const event of latest) {
    if (event.ev === 'committed' || event.ev === 'rolled-back') continue;
    const row = rows.get(event.step) ?? { step: event.step, state: 'current' as const, ...(event.t !== undefined && { at: event.t }) };
    // A terminal 'failed' ends without a 'fail' line before it (an uninstall's finish does); it marks its own row.
    if (event.ev === 'fail' || event.ev === 'failed') { row.state = 'fail'; row.code = event.code; }
    else if (row.state !== 'fail' && event.ev === 'skip') row.state = 'done';
    rows.set(event.step, row);
  }
  const list = [...rows.values()];
  const last = latest.filter(event => event.ev !== 'committed' && event.ev !== 'rolled-back').at(-1);
  for (const row of list) {
    if (row.state === 'fail') continue;
    if (done && done !== 'failed' || row.step !== last?.step) row.state = 'done';
    else if (done === 'failed') row.state = 'fail';
  }
  return list;
}

/** The finished share of the steps that have appeared; a committed operation fills it whatever rows remain. */
export function installBarOf(rows: readonly InstallStepRow[], done?: Outcome): number {
  if (!rows.length) return 0;
  if (done === 'committed') return 1;
  return Math.max(0, Math.min(1, rows.filter(row => row.state === 'done').length / rows.length));
}

/** The last `pf daemon:` line: the engine's own refusal to start, without any prefix. */
export function engineRefusalLine(log: string | undefined): string | undefined {
  if (!log) return undefined;
  for (const line of log.split('\n').reverse()) {
    const at = line.indexOf('pf daemon:');
    if (at >= 0) return line.slice(at).trim();
  }
  return undefined;
}
