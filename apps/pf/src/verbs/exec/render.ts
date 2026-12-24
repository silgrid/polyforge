import type { cli, protocol } from '@polyforge/contract/host';
import type { Writer } from '../../kernel/flag.ts';
import { orDash, printTable } from '../../render/index.ts';
import { displayName } from '../../shared/wi.ts';
import { sortStrings } from '../../shared/response.ts';

/** verbs_daemon.go onOff. */
export function onOff(b: boolean | undefined): string {
  return b ? 'on' : 'off';
}

/** Wire integers outside the safe number range keep their full precision. */
const n = (v: number | bigint | null | undefined): number => Number(v ?? 0);

/**
 * render.go renderStatus: the daemon line, the reload and task summaries, the workspace set (sorted), then one row per job — the
 * CANDIDATE, RETRY, VERIFY and ORIGIN columns only while some job has one.
 */
export function renderStatus(w: Writer, s: Partial<cli.StatusResponse>): void {
  let head = `daemon: ${s.machine_id ?? ''}`;
  if (s.display_name) head += ` (${s.display_name})`;
  head += `  auto: ${onOff(s.auto)}  max: ${n(s.queue?.max_concurrent)}`;
  head += `  queue: ${n(s.queue?.pending)} pending / ${n(s.queue?.running)} running\n`;
  w.write(head);
  renderReloadStatus(w, s.reload ?? null);
  renderTasksSummary(w, s.tasks ?? null);
  renderTestGate(w, s.test_gate ?? null);
  w.write(`workspaces: ${sortStrings(s.workspaces ?? []).join(', ')}\n\n`);
  const jobs = s.jobs ?? [];
  const has = <T>(v: T | null | undefined): v is T => v !== null && v !== undefined;
  const showOrigin = jobs.some((j) => has(j.origin));
  const showCandidate = jobs.some((j) => (j.candidate ?? '') !== '');
  const showRetry = jobs.some((j) => has(j.retry_in_sec));
  const showVerify = jobs.some((j) => has(j.verify_queue));
  const rows = jobs.map((j) => {
    const pid = n(j.agent_pid) > 0 ? String(n(j.agent_pid)) : '-';
    const spawn = n(j.spawn_n) > 0 ? '#' + String(n(j.spawn_n)) : '-';
    const row = [
      displayName(j.slug, j.work_item_id ?? ''), j.status ?? '', j.session_fingerprint || '-', spawn, pid,
      has(j.step_age_sec) ? mmssAgo(n(j.step_age_sec)) : '-', has(j.last_work_ago_sec) ? mmssAgo(n(j.last_work_ago_sec)) : '-',
    ];
    if (showCandidate) row.push(orDash(j.candidate ?? ''));
    if (showRetry) row.push(retryFace(j.retry_in_sec, j.retry_cause ?? ''));
    if (showVerify) row.push(verifyQueueFace(j.verify_queue ?? null));
    if (showOrigin) row.push(has(j.origin) ? (j.origin.kind ?? '') : '-');
    return row;
  });
  const cols = ['WORK ITEM', 'STATUS', 'SESSION', 'SPAWN', 'AGENT PID', 'STEP-AGE', 'LAST-WORK'];
  if (showCandidate) cols.push('CANDIDATE');
  if (showRetry) cols.push('RETRY');
  if (showVerify) cols.push('VERIFY');
  if (showOrigin) cols.push('ORIGIN');
  printTable(w, cols, rows);
}

/** render.go renderReloadStatus: keys pending a restart and keys a daemon flag overrides; nothing when neither. */
function renderReloadStatus(w: Writer, r: cli.ReloadStatus | null): void {
  if (r === null) return;
  const parts: string[] = [];
  if (r.pending && r.pending.length > 0) parts.push('pending restart: ' + r.pending.join(', '));
  if (r.overridden && r.overridden.length > 0) parts.push('overridden by flag: ' + r.overridden.join(', '));
  if (parts.length === 0) return;
  w.write(`reload: ${parts.join('; ')}\n`);
}

/** The test commands on this host, those that run first; nothing when there are none. */
function renderTestGate(w: Writer, gate: cli.TestGate | null): void {
  if (gate === null) return;
  const row = (state: string) => (r: cli.TestGateRow) =>
    [state, r.exclusive ? 'exclusive' : 'shared', r.who, mmssAgo(Math.trunc((Date.now() - Date.parse(r.since)) / 1000)), r.command];
  w.write('\n');
  printTable(w, ['TESTS', 'MODE', 'WHO', 'FOR', 'COMMAND'], [...(gate.held ?? []).map(row('running')), ...(gate.waiting ?? []).map(row('waiting'))]);
  w.write('\n');
}

/** render.go verifyQueueFace: "queued #2: <reason>"; "-" when none waits. */
function verifyQueueFace(q: protocol.WatchVerifyQueue | null): string {
  return q === null ? '-' : `queued #${n(q.position)}: ${q.reason ?? ''}`;
}

/** render.go retryFace: "retry in 3m: <cause>" (whole minutes rounded up from a minute on, seconds below). */
function retryFace(sec: number | bigint | null | undefined, cause: string): string {
  if (sec === null || sec === undefined) return '-';
  const s = n(sec);
  const inText = s >= 60 ? `${Math.floor((s + 59) / 60)}m` : `${Math.max(s, 0)}s`;
  return cause === '' ? 'retry in ' + inText : `retry in ${inText}: ${cause}`;
}

/** render.go mmssAgo: whole seconds as mm:ss (minutes unbounded). */
function mmssAgo(sec: number): string {
  const s = Math.max(sec, 0);
  const two = (x: number): string => String(x).padStart(2, '0');
  return `${two(Math.trunc(s / 60))}:${two(s % 60)}`;
}

/** render.go renderTasksSummary: the one-line task summary; nothing when the status carries none. */
function renderTasksSummary(w: Writer, t: cli.TaskSummary | null): void {
  if (t === null) return;
  w.write(`tasks: ${n(t.running)}/${n(t.limit)} running (completed ${n(t.completed)}, capped ${n(t.capped)}, failed ${n(t.failed)}, interrupted ${n(t.interrupted)})\n`);
}
