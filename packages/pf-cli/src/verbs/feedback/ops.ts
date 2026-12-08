// verbs/feedback ops — gather a draft, send a reviewed one, list what this install sent. The workstation service may
// call these in process, as it does the other verbs' ops.
//
// Reach: `pf feedback` is refused inside a workflow step and a task agent (its help group is data, which the kernel's
// step and task guards refuse before any work); the station's data dir holding the install key is not in a capsule
// either. A step agent therefore cannot send a report.

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import { dataDir, userHomeDir } from '@polyforge/pf-core/config';
import { decode, ERROR_CODES, protocol, type api } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import * as fb from '@polyforge/pf-core/feedback';
import { version } from '../../kernel/version.ts';
import type { OpContext } from '../../kernel/op.ts';
import { callEngine } from '../../transport/index.ts';
import { renderTranscript, watchOnce, watchTranscript } from '../watch/index.ts';

declare const __PF_FEEDBACK_ENDPOINT__: string | undefined;

/** The endpoint a release build carries ("" from source or a build without one). */
export const builtinEndpoint: string = typeof __PF_FEEDBACK_ENDPOINT__ === 'string' ? __PF_FEEDBACK_ENDPOINT__ : '';

export const EndpointEnv = 'PF_FEEDBACK_ENDPOINT';
export const IncludeValues = ['chat', 'code'] as const;

type Env = Readonly<Record<string, string | undefined>>;

/** The endpoint: the flag, else PF_FEEDBACK_ENDPOINT, else the build's ("" = none configured). */
export function resolveEndpoint(flag: string, env: Env): string {
  const e = flag.trim() || (env[EndpointEnv] ?? '').trim() || builtinEndpoint;
  if (e !== '') fb.intakeURL(e);
  return e;
}

/** <data-dir>/feedback of this Host. */
export function feedbackDir(env: Env): string {
  return fb.feedbackRoot(dataDir(userHomeDir(env), env));
}

// ---- preview -----------------------------------------------------------------------------------------------------

export interface PreviewInput {
  wi: string;
  step: string;
  include: string[];
  logs: string[];
  errorCode: string;
  kind: string;
  clientVersion: string;
}

function run(cmd: string, args: string[], cwd: string, env: Env, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, env: { PATH: env.PATH ?? '', HOME: env.HOME ?? '' }, timeout: timeoutMs, maxBuffer: 8 << 20 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

function oneLine(v: unknown, max = 300): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v) ?? '';
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
}

/** The work item's state and steps as lines. */
function workItemText(s: protocol.WatchSnapshot): string {
  const ex = s.execution;
  const lines = [
    `work item: ${s.slug || s.work_item}`,
    `hub status: ${s.hub_status ?? ''}`,
    `job: ${s.job?.status ?? (s.queued ? 'queued' : 'none on this host')}`,
  ];
  if (ex) {
    lines.push(`workflow: ${ex.workflow_status}, current step: ${ex.current_step || '-'}`);
    for (const [id, st] of Object.entries(ex.steps ?? {})) lines.push(`  step ${id}: ${st.status}`);
    if (ex.blocked) lines.push(`blocked: ${oneLine(ex.blocked)}`);
  }
  if (s.progress_error) lines.push(`progress error: ${s.progress_error}`);
  if (s.summary_error) lines.push(`summary error: ${s.summary_error}`);
  return lines.join('\n');
}

/** The draft the user reviews: every item kept; chat and code only when asked for. */
export async function preview(ctx: OpContext | null, cfgEngine: string, input: PreviewInput, env: Env, cwd: string, ctxErr: Error | null): Promise<fb.Draft> {
  for (const v of input.include) {
    if (!(IncludeValues as readonly string[]).includes(v)) throw new Error(`feedback preview: --include ${JSON.stringify(v)}: chat or code`);
  }
  if (input.include.includes('chat') && input.wi === '') throw new Error('feedback preview: --include chat needs --wi (the step agent conversation of that work item)');
  const versions: Record<string, string> = { pf: version };
  if (input.clientVersion !== '') versions.client = input.clientVersion;
  const items: fb.DraftItem[] = [];
  const unreachable = ctxErr ? `the station could not be reached: ${ctxErr.message}` : '';

  if (ctx) {
    try {
      const st = JSON.parse((await callEngine(ctx.engine, 'GET', '/status', { signal: AbortSignal.timeout(5_000) })).toString('utf8')) as { version?: string };
      if (st.version) versions.station = st.version;
    } catch {
      // the station's version is optional context
    }
  }

  let engineLine = cfgEngine === '' ? 'container engine: not configured' : `container engine: ${cfgEngine}`;
  if (cfgEngine !== '') {
    try {
      engineLine += ` (${(await run(cfgEngine, ['--version'], cwd, env, 3_000)).trim().split('\n')[0]})`;
    } catch {
      engineLine += ' (its --version did not answer)';
    }
  }
  items.push(fb.item('system', 'System', [`os: ${os.platform()} ${os.release()} ${os.arch()}`, `node: ${process.version}`, engineLine].join('\n')));

  if (input.wi !== '') {
    if (!ctx) {
      items.push(fb.item('work-item', `Work item ${input.wi}`, unreachable));
    } else {
      try {
        const snap = await watchOnce(ctx, { wi: input.wi, after: 0 });
        items.push(fb.item('work-item', `Work item ${snap.slug || input.wi}`, workItemText(snap)));
        const events = (snap.events ?? []).slice(-60).map((e) => `${e.at} ${e.kind} ${oneLine(e.body ?? '')}`);
        if (events.length > 0) items.push(fb.item('events', 'Recent events', events.join('\n')));
      } catch (err) {
        items.push(fb.item('work-item', `Work item ${input.wi}`, `could not be read: ${(err as Error).message}`));
      }
    }
  }

  for (const [i, path] of input.logs.entries()) {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (err) {
      throw new Error(`feedback preview: --log ${path}: ${(err as Error).message}`);
    }
    items.push(fb.item(input.logs.length === 1 ? 'log' : `log-${i + 1}`, `Log tail: ${path}`, text));
  }

  if (input.include.includes('chat')) {
    if (!ctx) items.push(fb.item('chat', 'Step agent conversation', unreachable));
    else {
      try {
        const raw = await watchTranscript(ctx, { wi: input.wi, step: input.step, limit: 200 });
        const ans = decode(protocol.TranscriptAnswer, raw.toString('utf8')) ?? ({} as protocol.TranscriptAnswer);
        items.push(fb.item('chat', `Step agent conversation${input.step ? ` (${input.step})` : ''}`, renderTranscript(input.wi, ans)));
      } catch (err) {
        items.push(fb.item('chat', 'Step agent conversation', `could not be read: ${(err as Error).message}`));
      }
    }
  }

  if (input.include.includes('code')) {
    let diff: string;
    try {
      diff = await run('git', ['diff', 'HEAD'], cwd, env, 10_000);
    } catch (err) {
      diff = `git diff HEAD in ${cwd} failed: ${(err as Error).message.split('\n')[0]}`;
    }
    items.push(fb.item('code', `Code changes (git diff HEAD in ${cwd})`, diff === '' ? '(no changes)' : diff));
  }

  const d: fb.Draft = { kind: input.kind || 'bug', summary: '', expected: '', versions, items };
  if (input.errorCode !== '') d.error_code = input.errorCode;
  return d;
}

// ---- send --------------------------------------------------------------------------------------------------------

export interface SendResult {
  id: string;
  /** sent | queued | rejected */
  state: string;
  endpoint: string;
  work_item_slug?: string;
  merged?: boolean;
  error?: string;
}

/**
 * Checks the reviewed draft (shape, then the secret scan: a hit refuses CORE-422 and nothing is stored), puts the
 * report into the outbox and tries it once. A failed try leaves it queued for the station's resend.
 */
export async function send(root: string, draft: fb.Draft, opts: { endpoint: string; screenshot: Uint8Array | null; fetch: fb.Fetch; now: () => Date }): Promise<SendResult> {
  let report: api.FeedbackSubmit;
  try {
    report = fb.reportOf(draft, fb.newReportID(), opts.screenshot ? fb.screenshotOf(opts.screenshot) : undefined);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrCoreBadInput, (err as Error).message);
  }
  const hit = fb.scanReport(report);
  if (hit) {
    throw new PfError(ERROR_CODES.ErrCoreSecret, `${hit.where} holds something shaped like a secret (${hit.pattern}): remove or edit that item and send again — nothing was stored`);
  }
  fb.enqueue(root, opts.endpoint, report, opts.now());
  const [r] = await fb.flush(root, { fetch: opts.fetch, now: opts.now, only: report.id, force: true });
  const base = { id: report.id, endpoint: opts.endpoint };
  if (!r) return { ...base, state: 'queued' };
  switch (r.outcome.kind) {
    case 'sent':
      return { ...base, state: 'sent', work_item_slug: r.outcome.accepted.work_item_slug, merged: r.outcome.accepted.merged };
    case 'rejected':
      return { ...base, state: 'rejected', error: r.outcome.error };
    default:
      return { ...base, state: 'queued', error: r.outcome.error };
  }
}

// ---- list --------------------------------------------------------------------------------------------------------

export interface ListRow {
  id: string;
  created_at: string;
  summary: string;
  /** queued | rejected | sent | received | fixing | fixed | wontfix */
  state: string;
  work_item_slug?: string;
  fixed_in?: string;
  reason?: string;
  error?: string;
  next_at?: string;
}

export interface ListResult {
  reports: ListRow[];
  /** the intakes that could not be asked, with why */
  unreachable: string[];
}

/** Every report of this install, the sent ones with the state the intake reports for them now. */
export async function list(root: string, opts: { fetch: fb.Fetch }): Promise<ListResult> {
  const rows: ListRow[] = [];
  for (const e of fb.readBox(root, fb.OutboxDir)) {
    rows.push({ id: e.id, created_at: e.created_at, summary: e.report.summary, state: 'queued', ...(e.last_error ? { error: e.last_error } : {}), ...(e.next_at ? { next_at: e.next_at } : {}) });
  }
  for (const e of fb.readBox(root, fb.RejectedDir)) {
    rows.push({ id: e.id, created_at: e.created_at, summary: e.report.summary, state: 'rejected', error: e.last_error ?? '' });
  }
  const sent = fb.readBox(root, fb.SentDir);
  const unreachable: string[] = [];
  const status = new Map<string, api.FeedbackStatus>();
  const endpoints = [...new Set(sent.map((e) => e.endpoint))];
  if (endpoints.length > 0) {
    const k = fb.installKey(root);
    for (const ep of endpoints) {
      try {
        for (const s of await fb.queryStatus(opts.fetch, ep, k)) status.set(s.client_id, s);
      } catch (err) {
        unreachable.push(`${ep}: ${(err as Error).message}`);
      }
    }
  }
  for (const e of sent) {
    const s = status.get(e.id);
    const row: ListRow = { id: e.id, created_at: e.created_at, summary: e.report.summary, state: s?.state ?? 'sent' };
    if (e.accepted?.work_item_slug) row.work_item_slug = e.accepted.work_item_slug;
    if (s?.fixed_in) row.fixed_in = s.fixed_in;
    if (s?.reason) row.reason = s.reason;
    rows.push(row);
  }
  rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return { reports: rows, unreachable };
}
