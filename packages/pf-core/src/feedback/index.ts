// feedback — a report for the harness maintainers: the draft a user reviews, the install key that signs it, the local
// outbox that keeps it until the maintainers' feedback intake accepted it, and the two signed calls to that intake
// (wire: internal/common/api/feedback.go). `pf feedback` and the station's resend timer both use this module, so a
// report is shaped, checked and sent one way.
//
// On disk, under <data-dir>/feedback/ (directories 0700, files 0600):
//   install.key           the install's own Ed25519 seed in hex, never the Cell's machine key: the intake learns
//                         nothing of the team's AIHub identity;
//   outbox/<id>.json      a report not yet accepted, with the endpoint it is for and its next try;
//   sent/<id>.json        an accepted report and the intake's answer;
//   rejected/<id>.json    a report the intake refused for good (bad input, too large, a secret).
// A report is never deleted here: it moves outbox → sent or rejected by one rename.

import { createHash, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { write as atomicWrite } from '../atomicfile/index.ts';
import type * as api from '../contract/gen/api.ts';
import {
  HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, newNonce, privateKeyFromSeed, publicKeyRaw, sign,
} from '../machinesign/index.ts';
import { PATTERNS } from '../secretpat/index.ts';

/** The header carrying the install's public key (Go api.HeaderInstallKey). */
export const HEADER_INSTALL_KEY = 'X-PF-Install-Key';
/** The intake's route under the endpoint. */
export const FEEDBACK_PATH = '/api/v1/feedback';

/** A context item's bounds: its last lines and bytes. */
export const ITEM_MAX_LINES = 200;
export const ITEM_MAX_BYTES = 32 << 10;
/** The intake's bounds (Go core.MaxFeedbackTextBytes, MaxFeedbackScreenshotBytes). */
export const MAX_TEXT_BYTES = 256 << 10;
export const MAX_SCREENSHOT_BYTES = 1 << 20;

/** Resend waits after each failed try, the last repeating. */
export const RESEND_BACKOFF_MS: readonly number[] = [5, 10, 20, 40, 60].map((m) => m * 60_000);

export const OutboxDir = 'outbox';
export const SentDir = 'sent';
export const RejectedDir = 'rejected';
export const InstallKeyFile = 'install.key';

/** One context item of a draft: keep=false (or removing it) leaves it out of the report. */
export interface DraftItem {
  id: string;
  label: string;
  content: string;
  /** the content's UTF-8 bytes (informational) */
  bytes?: number;
  keep?: boolean;
}

/** What `pf feedback preview` prints and `pf feedback send` reads back after the user reviewed it. */
export interface Draft {
  kind?: string;
  /** what happened */
  summary: string;
  /** what was expected */
  expected?: string;
  error_code?: string;
  versions?: Record<string, string>;
  items?: DraftItem[];
}

/** One outbox / sent / rejected record. */
export interface Envelope {
  id: string;
  endpoint: string;
  created_at: string;
  attempts: number;
  /** the earliest next try (RFC 3339; outbox only) */
  next_at?: string;
  last_error?: string;
  sent_at?: string;
  accepted?: api.FeedbackAccepted;
  report: api.FeedbackSubmit;
}

/** The dir of every feedback file under a data dir. */
export function feedbackRoot(dataDir: string): string {
  return join(dataDir, 'feedback');
}

/** An item's content cut to its last ITEM_MAX_LINES lines and ITEM_MAX_BYTES bytes (whole characters). */
export function tail(text: string): string {
  let lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines = lines.slice(0, -1);
  let out = lines.slice(-ITEM_MAX_LINES).join('\n');
  const buf = Buffer.from(out, 'utf8');
  if (buf.length > ITEM_MAX_BYTES) {
    let start = buf.length - ITEM_MAX_BYTES;
    while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
    out = buf.subarray(start).toString('utf8');
  }
  return out;
}

/** A draft item with its byte count filled in and its content cut to the bounds. */
export function item(id: string, label: string, content: string): DraftItem {
  const c = tail(content);
  return { id, label, content: c, bytes: Buffer.byteLength(c, 'utf8'), keep: true };
}

/** The first secret shape in the report's text: where and which pattern; null = clean. Mirrors the intake's scan. */
export function scanReport(r: api.FeedbackSubmit): { where: string; pattern: string } | null {
  const fields: [string, string][] = [['summary', r.summary], ['expected', r.expected ?? ''], ['error_code', r.error_code ?? '']];
  for (const k of Object.keys(r.versions ?? {}).sort()) fields.push([`versions.${k}`, r.versions![k]!]);
  for (const it of r.context ?? []) fields.push([`context.${it.id}`, `${it.label}\n${it.content}`]);
  for (const [where, text] of fields) {
    const p = PATTERNS.find((x) => x.re.test(text));
    if (p) return { where, pattern: p.name };
  }
  return null;
}

/** A fresh report id (the intake's client id: 1-64 of A-Z a-z 0-9 _ -). */
export function newReportID(): string {
  return randomUUID();
}

/** The report a reviewed draft sends: kept items only; throws on a draft the intake would refuse as malformed. */
export function reportOf(d: Draft, id: string, screenshot?: api.FeedbackScreenshot): api.FeedbackSubmit {
  if (typeof d !== 'object' || d === null) throw new Error('the draft is not a JSON object');
  const summary = typeof d.summary === 'string' ? d.summary.trim() : '';
  if (summary === '') throw new Error('the draft has no summary (what happened)');
  const kind = d.kind ?? '';
  if (kind !== '' && kind !== 'bug' && kind !== 'suggestion') throw new Error(`kind ${JSON.stringify(kind)}: bug or suggestion`);
  const r: api.FeedbackSubmit = { id, summary };
  if (kind !== '') r.kind = kind;
  if ((d.expected ?? '').trim() !== '') r.expected = d.expected!.trim();
  if ((d.error_code ?? '').trim() !== '') r.error_code = d.error_code!.trim();
  const versions: Record<string, string> = {};
  for (const [k, v] of Object.entries(d.versions ?? {})) if (typeof v === 'string' && v !== '') versions[k] = v;
  if (Object.keys(versions).length > 0) r.versions = versions;
  const items = (d.items ?? []).filter((it) => it && it.keep !== false);
  for (const it of items) {
    if (typeof it.id !== 'string' || it.id.trim() === '' || typeof it.content !== 'string') throw new Error('every kept item needs an id and a content');
  }
  if (items.length > 0) r.context = items.map((it) => ({ id: it.id, label: it.label ?? it.id, content: it.content }));
  if (screenshot) r.screenshot = screenshot;
  let size = Buffer.byteLength(r.summary) + Buffer.byteLength(r.expected ?? '') + Buffer.byteLength(r.error_code ?? '');
  for (const it of r.context ?? []) size += Buffer.byteLength(it.id) + Buffer.byteLength(it.label) + Buffer.byteLength(it.content);
  for (const [k, v] of Object.entries(r.versions ?? {})) size += k.length + Buffer.byteLength(v);
  if (size > MAX_TEXT_BYTES) throw new Error(`the report's text is ${size} bytes, over the ${MAX_TEXT_BYTES}-byte bound: remove an item`);
  return r;
}

/** An image file as the report's screenshot (PNG or JPEG by its magic bytes, at most MAX_SCREENSHOT_BYTES). */
export function screenshotOf(data: Uint8Array): api.FeedbackScreenshot {
  const b = Buffer.from(data);
  let type = '';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) type = 'image/png';
  else if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) type = 'image/jpeg';
  if (type === '') throw new Error('the screenshot is neither a PNG nor a JPEG');
  if (b.length > MAX_SCREENSHOT_BYTES) throw new Error(`the screenshot is ${b.length} bytes, over the ${MAX_SCREENSHOT_BYTES}-byte bound`);
  return { type, data: b.toString('base64') };
}

// ---- the install key ---------------------------------------------------------------------------------------------

/** An install's signing identity. */
export interface InstallKey {
  key: KeyObject;
  /** standard base64 of the 32 public-key bytes (the X-PF-Install-Key header) */
  pub: string;
  /** fbi_ + the first 16 bytes of sha256(public key), hex (Go FeedbackInstallID) */
  id: string;
}

/** The install id of a raw public key. */
export function installID(pub: Uint8Array): string {
  return 'fbi_' + createHash('sha256').update(pub).digest().subarray(0, 16).toString('hex');
}

function keyOfSeed(seedHex: string): InstallKey {
  const seed = Buffer.from(seedHex.trim(), 'hex');
  if (seed.length !== 32) throw new Error('the feedback install key is not a 32-byte hex seed');
  const key = privateKeyFromSeed(seed);
  const raw = publicKeyRaw(key);
  return { key, pub: raw.toString('base64'), id: installID(raw) };
}

/** The install key under root, created on first use (exclusive create, so two first senders end with one key). */
export function installKey(root: string): InstallKey {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, InstallKeyFile);
  try {
    return keyOfSeed(readFileSync(path, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const seedHex = randomBytes(32).toString('hex');
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return keyOfSeed(readFileSync(path, 'utf8'));
    throw err;
  }
  try {
    writeSync(fd, seedHex + '\n');
  } finally {
    closeSync(fd);
  }
  return keyOfSeed(seedHex);
}

// ---- the outbox --------------------------------------------------------------------------------------------------

function dirOf(root: string, sub: string): string {
  const d = join(root, sub);
  mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

function writeEnvelope(path: string, e: Envelope): void {
  atomicWrite(path, Buffer.from(JSON.stringify(e, null, 2) + '\n', 'utf8'), 0o600);
}

/** Puts a report into the outbox, due now. */
export function enqueue(root: string, endpoint: string, report: api.FeedbackSubmit, now: Date): Envelope {
  const e: Envelope = { id: report.id, endpoint, created_at: now.toISOString(), attempts: 0, next_at: now.toISOString(), report };
  writeEnvelope(join(dirOf(root, OutboxDir), `${report.id}.json`), e);
  return e;
}

/** Every record in one of the three dirs (an unreadable file is skipped), oldest first. */
export function readBox(root: string, sub: string): Envelope[] {
  let names: string[];
  try {
    names = readdirSync(join(root, sub)).filter((n) => n.endsWith('.json') && !n.startsWith('.'));
  } catch {
    return [];
  }
  const out: Envelope[] = [];
  for (const n of names) {
    try {
      out.push(JSON.parse(readFileSync(join(root, sub, n), 'utf8')) as Envelope);
    } catch {
      // a half-written or foreign file: left alone
    }
  }
  return out.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** The fetch the calls use (global fetch, or a test's). */
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: Uint8Array; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

/** The intake's URL of an endpoint (an AIHub base URL, a path prefix allowed). */
export function intakeURL(endpoint: string): URL {
  const u = new URL(endpoint);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`feedback endpoint ${endpoint}: http or https only`);
  u.pathname = u.pathname.replace(/\/+$/, '') + FEEDBACK_PATH;
  u.search = '';
  u.hash = '';
  return u;
}

async function signedCall(fetchFn: Fetch, endpoint: string, k: InstallKey, method: string, body: Uint8Array | null, timeoutMs: number): Promise<{ status: number; text: string }> {
  const u = intakeURL(endpoint);
  const ts = Math.floor(Date.now() / 1000);
  const nonce = newNonce();
  const headers: Record<string, string> = {
    [HEADER_INSTALL_KEY]: k.pub,
    [HEADER_TIMESTAMP]: String(ts),
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: sign(k.key, method, u.pathname, body ?? Buffer.alloc(0), ts, k.id, nonce),
  };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetchFn(u.toString(), { method, headers, ...(body ? { body } : {}), signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, text: await res.text() };
}

/** The outcome of one send try. */
export type TryOutcome =
  | { kind: 'sent'; accepted: api.FeedbackAccepted }
  | { kind: 'rejected'; error: string }
  | { kind: 'kept'; error: string };

function errorLine(status: number, text: string): string {
  try {
    const j = JSON.parse(text) as { code?: string; detail?: string };
    if (j && typeof j.code === 'string') return `${j.code}: ${j.detail ?? ''}`.trim();
  } catch {
    // not an envelope
  }
  const first = text.split('\n')[0]!.trim().slice(0, 200);
  return `HTTP ${status}${first !== '' ? `: ${first}` : ''}`;
}

/** One POST of a report; 400/413/422 are final, anything else (404 intake closed, 401, 429, 5xx, no network) is kept. */
export async function postReport(fetchFn: Fetch, endpoint: string, k: InstallKey, report: api.FeedbackSubmit, timeoutMs = 30_000): Promise<TryOutcome> {
  let ans: { status: number; text: string };
  try {
    ans = await signedCall(fetchFn, endpoint, k, 'POST', Buffer.from(JSON.stringify(report), 'utf8'), timeoutMs);
  } catch (err) {
    return { kind: 'kept', error: `not reached: ${(err as Error).message}` };
  }
  if (ans.status === 200 || ans.status === 201) {
    try {
      return { kind: 'sent', accepted: JSON.parse(ans.text) as api.FeedbackAccepted };
    } catch {
      return { kind: 'kept', error: `HTTP ${ans.status}: an answer that is not JSON` };
    }
  }
  const line = errorLine(ans.status, ans.text);
  if (ans.status === 400 || ans.status === 413 || ans.status === 422) return { kind: 'rejected', error: line };
  return { kind: 'kept', error: line };
}

/** The install's reports as the intake sees them (GET). Throws when the intake cannot answer. */
export async function queryStatus(fetchFn: Fetch, endpoint: string, k: InstallKey, timeoutMs = 15_000): Promise<api.FeedbackStatus[]> {
  const ans = await signedCall(fetchFn, endpoint, k, 'GET', null, timeoutMs);
  if (ans.status !== 200) throw new Error(errorLine(ans.status, ans.text));
  const j = JSON.parse(ans.text) as api.FeedbackStatusList;
  return j.reports ?? [];
}

/** The wait after the n-th failed try (n ≥ 1). */
export function backoffMs(attempts: number): number {
  return RESEND_BACKOFF_MS[Math.min(Math.max(attempts, 1), RESEND_BACKOFF_MS.length) - 1]!;
}

/** What one flush did to one report. */
export interface FlushResult {
  id: string;
  outcome: TryOutcome;
}

/**
 * flush tries every outbox report that is due (or only the one named): an accepted one moves to sent/, a refused one
 * to rejected/, any other stays with its next try pushed back. Never throws for one report's failure. A report
 * another sender moved meanwhile is skipped; a resend of one the intake already took answers the first acceptance.
 */
export async function flush(root: string, opts: { fetch: Fetch; now: () => Date; only?: string; force?: boolean }): Promise<FlushResult[]> {
  const out: FlushResult[] = [];
  const pending = readBox(root, OutboxDir).filter((e) => opts.only === undefined || e.id === opts.only);
  if (pending.length === 0) return out;
  const k = installKey(root);
  for (const e of pending) {
    const now = opts.now();
    if (!opts.force && e.next_at && Date.parse(e.next_at) > now.getTime()) continue;
    let outcome: TryOutcome;
    if (e.endpoint === '') outcome = { kind: 'kept', error: 'no feedback endpoint is configured' };
    else outcome = await postReport(opts.fetch, e.endpoint, k, e.report);
    const from = join(root, OutboxDir, `${e.id}.json`);
    // another sender took it meanwhile: rewriting it here would bring it back into the outbox
    if (!existsSync(from)) continue;
    e.attempts += 1;
    try {
      if (outcome.kind === 'sent') {
        e.sent_at = opts.now().toISOString();
        e.accepted = outcome.accepted;
        delete e.next_at;
        delete e.last_error;
        writeEnvelope(from, e);
        renameSync(from, join(dirOf(root, SentDir), `${e.id}.json`));
      } else if (outcome.kind === 'rejected') {
        e.last_error = outcome.error;
        delete e.next_at;
        writeEnvelope(from, e);
        renameSync(from, join(dirOf(root, RejectedDir), `${e.id}.json`));
      } else {
        e.last_error = outcome.error;
        e.next_at = new Date(opts.now().getTime() + backoffMs(e.attempts)).toISOString();
        writeEnvelope(from, e);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      continue; // another sender moved it
    }
    out.push({ id: e.id, outcome });
  }
  return out;
}

/** True when the outbox holds a report (a cheap look for the resend timer). */
export function outboxHasMail(root: string): boolean {
  try {
    return readdirSync(join(root, OutboxDir)).some((n) => n.endsWith('.json') && !n.startsWith('.'));
  } catch {
    return false;
  }
}
