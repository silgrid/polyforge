// Go: internal/polyforge/stepcall/handoff.go (polyforge#286 dev.29 D3a).
//
// `pf step handoff` — the statuses a dispatch ends with, the body's shape
// (the seven template sections, the re-entry section, the length bound) and
// the section the daemon appends to artifacts/handoff.md: a header it stamps
// from its own records over the body verbatim. The checks here are shape
// only: the daemon never reads the body for a verdict, nor the owner's words
// for a meaning.

import { mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { go, type GoType } from '@polyforge/pf-core/contract';
import { HandoffMD, type AskLine, type GoInt, type SpawnAccess } from '@polyforge/pf-core/capsule';
import { WrappedError } from '@polyforge/pf-core/errors';
import { pathError, encodeGoString, trimSpace } from '@polyforge/pf-core/gostd';
import { LangEN, bodySectionsOf, labelsOf, reentrySectionOf, sprintf } from './language.ts';
import type { UsageSummary } from './usage.ts';

// The verbs of `pf step` (a call line's verb).
export const VerbHandoff = 'handoff';
export const VerbAsk = 'ask';
export const VerbRecall = 'recall';
export const VerbMemoryShow = 'memory.show';
export const VerbRemember = 'remember';
/**
 * `pf step lock-check`: the daemon renews the landing lease of the named
 * claim repo and refuses a merge when the ticket no longer holds it
 * (polyforge#245, decided Q6).
 */
export const VerbLockCheck = 'lock-check';
/**
 * Prefixes the heavy-run lease verbs of `pf step heavy`: heavy.enter, heavy.wait, heavy.renew, heavy.release.
 */
export const VerbHeavyPrefix = 'heavy.';
/** Prefixes the hub verbs: hub.get, hub.list, hub.file, hub.attrs, hub.wrap-attrs, hub.batch. */
export const VerbHubPrefix = 'hub.';
/**
 * The run-note verbs: a note of the step's own work item, its list, the wrap's mark. Made at once (not pending): a
 * note outlives a dispatch that fails or parks.
 */
export const VerbNoteAdd = 'note.add';
export const VerbNoteList = 'note.list';
export const VerbNoteMark = 'note.mark';
export const VerbFollowupAdd = 'followup.add';
export const VerbFollowupList = 'followup.list';

// The statuses a dispatch hands off with.
export const StatusDone = 'done';
export const StatusFail = 'fail';
export const StatusBlocked = 'blocked';
export const StatusCancel = 'cancel';
export const StatusWaive = 'waive';
export const StatusRewind = 'rewind';
/** A gate's pass with a targeted fix owed: the lane's fixup_only step after it runs before the lane goes on. */
export const StatusFixup = 'fixup';

/** The closed status set, in the design's order. */
export const Statuses: readonly string[] = Object.freeze([StatusDone, StatusFixup, StatusFail, StatusBlocked, StatusCancel, StatusWaive, StatusRewind]);

/** Whether s is one of Statuses. */
export function isStatus(s: string): boolean {
  return Statuses.includes(s);
}

/** Whether status is a pass (done, or a gate's fixup): the round's pending hub writes are made. */
export function isPass(status: string): boolean {
  return status === StatusDone || status === StatusFixup;
}

/** Whether status carries out an owner's word and so must cite the owner's message (--per-owner). */
export function needsOwner(status: string): boolean {
  return status === StatusCancel || status === StatusWaive || status === StatusRewind;
}

/**
 * `pf step handoff`'s request: the status, the body's text (the CLI reads
 * --body @file), the evidence paths (absolute, or relative to the capsule
 * root), the rewind target, the stamp of the owner message the status
 * carries out, and a one-line reason.
 */
export interface HandoffArgs {
  status: string;
  body: string;
  evidence?: string[] | null;
  to?: string;
  per_owner?: string;
  reason?: string;
  /** blocked only: why the work item parks (StepParkKinds) */
  park?: string;
  /** with --per-owner: the result files whose reds the cited owner message releases */
  accepts?: string[] | null;
}
export const HandoffArgs: GoType<HandoffArgs> = go.struct('stepcall.HandoffArgs', () => [
  go.field('status', go.string),
  go.field('body', go.string),
  go.field('evidence', go.slice(go.string), 'omitempty'),
  go.field('to', go.string, 'omitempty'),
  go.field('per_owner', go.string, 'omitempty'),
  go.field('reason', go.string, 'omitempty'),
  go.field('park', go.string, 'omitempty'),
  go.field('accepts', go.slice(go.string), 'omitempty'),
]);

/** Bounds a body, in characters (Unicode code points). */
export const MaxBodyChars = 6000;

/** A Markdown ATX heading's text (Go's `.` is any rune but \n: [^\n] here, JS's `.` also stops at \r, U+2028, U+2029). */
const headingRe = /^ {0,3}#{1,6}[ \t]+([^\n]*?)[ \t#]*$/u;

/** The text of every ATX heading of body. */
export function headingNames(body: string): string[] {
  const out: string[] = [];
  for (const line of body.split('\n')) {
    const m = headingRe.exec(line.replace(/\r+$/, ''));
    if (m) out.push(trimSpace(m[1]!));
  }
  return out;
}

/** Whether a heading's text names section: the name alone, or the name followed by a separator and more ("结论：通过"). */
function headingIs(text: string, section: string): boolean {
  if (!text.startsWith(section)) return false;
  const rest = text.slice(section.length);
  if (rest === '') return true;
  const r = String.fromCodePoint(rest.codePointAt(0)!);
  return ' \t：:（(-—·|'.includes(r);
}

/** utf8.RuneCountInString of a well-formed string. */
function runeCount(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/**
 * Checks a body's shape against lang's headings (the language the dispatch
 * was told; absent or unknown is DefaultLanguage): well-formed (Go: valid
 * UTF-8; TS: no lone surrogate, which no UTF-8 can carry), at most
 * MaxBodyChars, a heading for every bodySectionsOf entry, and on a re-entry
 * one for reentrySectionOf. Answers every defect at once, null when the
 * body is well-shaped.
 */
export function checkBody(body: string, reentry: boolean, lang: string): Error | null {
  const sections = bodySectionsOf(lang);
  const reentrySection = reentrySectionOf(lang);
  if (!body.isWellFormed()) return new Error('the body is not valid UTF-8');
  const defects: string[] = [];
  if (trimSpace(body) === '') return new Error(`the body is empty: it carries the template's sections (${sections.join(' / ')})`);
  const n = runeCount(body);
  if (n > MaxBodyChars) defects.push(`the body is ${n} characters, over the ${MaxBodyChars} bound — put the detail into files and name their paths`);
  const names = headingNames(body);
  const want = [...sections];
  if (reentry) want.push(reentrySection);
  const missing = want.filter((s) => !names.some((h) => headingIs(h, s)));
  if (missing.length > 0) {
    let msg = `the body lacks the section heading(s) ${missing.join(', ')}`;
    if (reentry && missing.includes(reentrySection)) {
      msg += ` (this step handed off before: a re-run carries "${reentrySection}", answering the previous round point by point)`;
    }
    defects.push(msg);
  }
  return defects.length > 0 ? new Error(defects.join('; ')) : null;
}

/** One task repo's span over a hand-off: the commit it started from ("" = unknown), the commit it ended at and the diff stat between them. */
export interface RepoChange {
  repo: string;
  start?: string;
  end?: string;
  stat?: string;
}

/** What the daemon stamps on a section: its own records, never the step's words (but the owner's, verbatim). */
export interface Header {
  /** the seq of the hand-off's call line */
  call?: GoInt;
  step?: string;
  round?: GoInt;
  spawn?: GoInt;
  startedAt?: string;
  endedAt?: string;
  duration?: string;
  model?: string;
  status?: string;
  to?: string;
  reason?: string;
  /** the step's events of this round (re-dispatches, model switches), one line each */
  events?: readonly string[] | null;
  /** the owner's messages to the step in this round */
  ownerMessages?: readonly AskLine[] | null;
  /** the owner message the status carries out (null = none) */
  perOwner?: AskLine | null;
  repos?: readonly RepoChange[] | null;
  evidence?: readonly string[] | null;
  /** the dispatch's agent language (its spawn-journal line): the labels the header is stamped in */
  language?: string;
  usage?: UsageSummary;
  /** the access the dispatch ran under (its spawn-journal line; polyforge#286 dev.31); null = the step declares none */
  access?: SpawnAccess | null;
}

/**
 * The access row's value (polyforge#286 dev.31): the access in effect, then what the harness did not enforce, in the
 * header's language (the label table is frozen with the Go oracle, so the row's words live here, as usage's do).
 */
function accessCell(a: SpawnAccess, en: boolean): string {
  const [sep, list, semi, none, notEnforced, open, close] = en
    ? [', ', ', ', '; ', 'none', 'not enforced: ', ' (', ')']
    : ['，', '、', '；', '无', '未生效：', '（', '）'];
  const deny = (a.deny ?? []).length > 0 ? (a.deny ?? []).join(list) : none;
  let v = [`files ${a.files ?? ''}`, `network ${a.network ?? ''}`, `deny ${deny}`].join(sep);
  const degraded = a.degraded ?? [];
  if (degraded.length > 0) v += semi + notEnforced + degraded.map((d) => `${d.key ?? ''} ${d.value ?? ''}${open}${d.reason ?? ''}${close}`).join(list);
  return v;
}

/** The section the daemon appends: the stamped header, in the labels of the header's language, then the body verbatim. */
export function renderSection(h: Header, body: string): string {
  const l = labelsOf(h.language ?? '');
  const int = (v: GoInt | undefined) => String(v ?? 0);
  let status = h.status ?? '';
  if (status === StatusRewind && h.to) status += ' → ' + h.to;
  let b = '';
  b += sprintf('\n---\n\n## ' + l.sectionTitle + '\n\n', h.step ?? '', int(h.round), int(h.spawn), status);
  b += sprintf('<!-- ' + l.stampNote + ' -->\n\n', int(h.call));
  b += `| ${l.item} | ${l.value} |\n|---|---|\n`;
  const row = (k: string, v: string) => {
    b += `| ${k} | ${(v === '' ? '—' : v).replaceAll('|', '\\|')} |\n`;
  };
  row(l.step, h.step ?? '');
  row(l.round, int(h.round));
  row(l.dispatch, int(h.spawn));
  row(l.started, h.startedAt ?? '');
  row(l.ended, h.endedAt ?? '');
  row(l.duration, h.duration ?? '');
  row(l.model, h.model ?? '');
  row(l.status, status);
  const u = h.usage;
  const known = u?.known ?? false;
  const subs = u?.includesSubagents ?? false;
  const n = (v: GoInt | undefined) => String(v ?? 0);
  if (h.language === LangEN || !h.language) {
    row(l.usage, known ? `input ${n(u!.input)}, cache read ${n(u!.cacheRead)}, cache write ${n(u!.cacheWrite)}, output ${n(u!.output)}, context peak ${n(u!.contextPeak)}` : 'unknown');
    row(l.usageScope, subs ? 'included' : 'excluded');
  } else {
    row(l.usage, known ? `输入 ${n(u!.input)}，缓存读 ${n(u!.cacheRead)}，缓存写 ${n(u!.cacheWrite)}，输出 ${n(u!.output)}，上下文峰值 ${n(u!.contextPeak)}` : '未知');
    row(l.usageScope, subs ? '包含' : '不包含');
  }
  if (h.access) {
    const en = h.language === LangEN || !h.language;
    row(en ? 'Access' : '授权', accessCell(h.access, en));
  }
  if (h.reason) row(l.reason, h.reason);
  row(l.evidence, (h.evidence ?? []).map((p) => '`' + p + '`').join(', '));
  b += `\n**${l.repoCommits}**\n\n`;
  const repos = h.repos ?? [];
  if (repos.length === 0) b += `- ${l.noRepo}\n`;
  for (const r of repos) {
    const start = r.start ? r.start : l.startUnknown;
    b += sprintf('- `%s`: `%s` → `%s`' + l.repoStat + '\n', r.repo ?? '', start, r.end ?? '', r.stat ?? '');
  }
  const events = h.events ?? [];
  if (events.length > 0) {
    b += `\n**${l.roundEvents}**\n\n`;
    for (const e of events) b += `- ${e}\n`;
  }
  b += `\n**${l.ownerMessages}**\n\n`;
  const msgs = h.ownerMessages ?? [];
  if (msgs.length === 0) b += `- ${l.none}\n`;
  for (const m of msgs) b += quoted(ownerLabel(m), m.text ?? '');
  if (h.perOwner) {
    b += `\n**${l.perOwner}**\n\n`;
    b += quoted(ownerLabel(h.perOwner), h.perOwner.text ?? '');
  }
  b += `\n### ${l.body}\n\n`;
  b += trimRightNewlines(body);
  b += '\n';
  return b;
}

function trimRightNewlines(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x0a) end--;
  return s.slice(0, end);
}

/** One owner message's label: its stamp, its kind and its writer. */
function ownerLabel(m: AskLine): string {
  let label = (m.at ?? '') + ' · ' + (m.kind ?? '');
  if (m.by) label += ' · ' + m.by;
  return label;
}

/** One verbatim text under a label, fenced so no line of it is read as Markdown (the fence is longer than any tilde run in it). */
function quoted(label: string, text: string): string {
  let fence = '~~~';
  while (text.includes(fence)) fence += '~';
  return `- ${label}\n\n${fence}\n${trimRightNewlines(text)}\n${fence}\n\n`;
}

/** A capsule's hand-off document path. */
export function handoffPath(capsuleDir: string): string {
  return join(capsuleDir, HandoffMD);
}

/**
 * Appends one section to the capsule's hand-off document (created on the
 * first append, 0644, artifacts/ 0755 with it) and fsyncs it. The section is
 * a Go string (an escaped invalid byte is written as that byte).
 */
export async function appendHandoff(capsuleDir: string, section: string): Promise<void> {
  const path = handoffPath(capsuleDir);
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  } catch (e) {
    throw new WrappedError('handoff: ', pathError('mkdir', dirname(path), e));
  }
  let fh;
  try {
    fh = await open(path, 'a', 0o644);
  } catch (e) {
    throw new WrappedError('handoff: ', pathError('open', path, e));
  }
  try {
    const data = encodeGoString(section);
    let off = 0;
    while (off < data.length) {
      try {
        off += (await fh.write(data, off, data.length - off, null)).bytesWritten;
      } catch (e) {
        throw new WrappedError('handoff: ', pathError('write', path, e));
      }
    }
    try {
      await fh.sync();
    } catch (e) {
      throw new WrappedError('handoff: ', pathError('sync', path, e));
    }
  } finally {
    await fh.close().catch(() => {});
  }
}
