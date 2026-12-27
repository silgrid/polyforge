// verbs/feedback ops — gather a draft, turn a reviewed one into a prefilled GitHub issue link, or file it with the
// host's gh. The workstation service may call preview and issue in process, as it does the other verbs' ops.
//
// Reach: `pf feedback` is refused inside a workflow step and a task agent (its help group is data, which the kernel's
// step and task guards refuse before any work) and to the butler. Only submit sends anything, and only once the user
// agreed to the draft they saw: that is the polyforge-feedback skill's to keep, no program can tell.

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import { ERROR_CODES, protocol } from '../../../../contract/index.ts';
import { PfError, withHomebrewBin } from '@polyforge/kernel';
import * as fb from '../../feedback/index.ts';
import { ghEnv } from '../../github.ts';
import { socket, type CallInput, type Operation } from '@polyforge/contract';

type PreviewSource = {
  station(operation: Operation, input?: CallInput): Promise<Buffer>;
  snapshot(wi: string): Promise<protocol.WatchSnapshot>;
  chat(wi: string, step: string): Promise<string>;
};

export const IncludeValues = ['chat', 'code'] as const;

type Env = Readonly<Record<string, string | undefined>>;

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
export async function preview(ctx: PreviewSource | null, cfgEngine: string, input: PreviewInput, env: Env, cwd: string, ctxErr: Error | null, version: string): Promise<fb.Draft> {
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
      const st = JSON.parse((await ctx.station(socket.getStatus, { signal: AbortSignal.timeout(5_000) })).toString('utf8')) as { version?: string };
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
        const snap = await ctx.snapshot(input.wi);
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
        const text = await ctx.chat(input.wi, input.step);
        items.push(fb.item('chat', `Step agent conversation${input.step ? ` (${input.step})` : ''}`, text));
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

// ---- issue -------------------------------------------------------------------------------------------------------

export interface IssueResult {
  title: string;
  /** the prefilled new-issue link */
  url: string;
  /** the body's part the link could not carry ("" when none): the user pastes it into the issue */
  rest: string;
}

export interface SubmitResult extends IssueResult {
  /** true: gh filed it and url is the issue itself; false: url and rest are issue's and reason says why */
  submitted: boolean;
  reason?: string;
}

/** The reviewed draft's issue, once its shape and the secret scan pass (a hit refuses CORE-422 naming the item). */
function checked(draft: fb.Draft): fb.Issue {
  let is: fb.Issue;
  try {
    is = fb.issueOf(draft);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrCoreBadInput, (err as Error).message);
  }
  const hit = fb.scanDraft(draft);
  if (hit) {
    throw new PfError(ERROR_CODES.ErrCoreSecret, `${hit.where} holds something shaped like a secret (${hit.pattern}): remove or edit that item and try again`);
  }
  return is;
}

/** Checks the reviewed draft and answers the prefilled new-issue link. Nothing is stored or sent. */
export function issue(draft: fb.Draft): IssueResult {
  const is = checked(draft);
  return { title: is.title, ...fb.issueURL(is) };
}

/** Checks the reviewed draft and files it with the host's gh; when gh cannot, answers issue's link and why. */
export async function submit(draft: fb.Draft, env: Env): Promise<SubmitResult> {
  const is = checked(draft);
  const home = env.HOME || os.homedir();
  const gh = ghEnv(home, env);
  gh.PATH = withHomebrewBin(gh.PATH!, home);
  const ran = await new Promise<{ url: string } | { reason: string }>((resolve) => {
    const child = execFile('gh', ['issue', 'create', '-R', fb.ISSUE_REPO, '--title', is.title, '--body-file', '-'], { env: gh, timeout: 30_000 }, (err, stdout, stderr) => {
      if (!err) resolve({ url: stdout.trim() });
      else resolve({ reason: err.killed ? 'gh did not answer in 30 s' : (stderr.trim() || err.message).split('\n')[0]! });
    });
    // A gh that is not signed in exits without reading the body; its exit code is the answer, not the broken pipe.
    child.stdin!.on('error', () => {});
    child.stdin!.end(is.body);
  });
  if ('url' in ran) return { title: is.title, url: ran.url, rest: '', submitted: true };
  return { title: is.title, ...fb.issueURL(is), submitted: false, reason: ran.reason };
}
