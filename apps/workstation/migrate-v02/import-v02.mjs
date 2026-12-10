#!/usr/bin/env node
// import-v02.mjs — imports a migration export package (`pf-v02-export/2`, and MIG-EXP's `pf-v02-export/1` that dev.28–dev.31
// write) into one v0.3 workspace (MIG02c §2–§7; v2: polyforge#319).
//
// v2 repositories arrive as remote + commits + a bundle of the unpushed commits: a missing .repo/<name> is cloned from
// its recorded remote to the same commits and the bundle applied on top; a repository under capsules/ or scratch/ has
// its unpushed commits fetched into the .repo/<name> it belongs to, under refs/heads/v02/<its old path>/* (no worktree is
// recreated). A clone that fails (no credentials, remote gone) is a named row, not a failed import: running apply again
// retries exactly those. The environment snapshot lands as v02-import/<pkg8>/environment-snapshot.json, the credentials
// to log in again are listed.
//
// The import session's AI runs this script and only talks to the user; the script does the parsing, the id mapping,
// the journal and the undo. The AIHub data comes as the package's JSON records (no database, no schema migration;
// owner 12-03 v4). It never writes SQLite: work items, comments and memories go through pf verbs, sessions
// through the host's import interface (MIG-VSESS), files straight into the workspace. Every action is journaled before
// it runs (intent → done), so a retry resumes where it stopped and `undo` reverses only what this import wrote and
// nobody has changed since.
//
//   node import-v02.mjs inspect <import.json> [--decisions <file>]   preview: counts, conflicts, targets, resume check
//   node import-v02.mjs apply   <import.json> [--decisions <file>]   import (decisions: target + one answer per conflict)
//   node import-v02.mjs resume  <import.json> <work item>            G1 adopt of one imported work item's capsule
//   node import-v02.mjs undo    <import.json>                        reverse this import
//
// Output: one JSON document on stdout. Exit 0 done, 1 refused ({ok:false, code, detail}), 2 unexpected failure.
// Environment: IMPORT_V02_PF names the pf executable (default `pf` on PATH).
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, copyFileSync, createReadStream, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, statfsSync,
  unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGunzip } from 'node:zlib';

/**
 * The package formats this importer reads (manifest `format`): v1 (MIG-EXP §4) is the data contract of the export kits
 * already released (dev.28–dev.31) and of packages on users' disks — not transition code. Deletion condition: drop
 * 'pf-v02-export/1' (and normalizeManifest's v1 reading, repoAction's v1 branch, importRepoV1, and the v1 format in
 * apps/workstation/service/migration-ssh.ts readManifest) in the release after the one following v0.3.0 (owner ruling ⑦,
 * 12-06).
 */
export const FORMATS = Object.freeze(['pf-v02-export/1', 'pf-v02-export/2']);
/** The JSON record formats it reads (manifest `records.format`; MIG-EXP increment 3). */
export const RECORD_FORMATS = Object.freeze(['pf-v02-records/1']);
/** The record files a package may carry, by the name the manifest's `records.files` gives them. */
const RECORD_TABLES = Object.freeze(['projects', 'users', 'workItems', 'dependencies', 'comments', 'events', 'notes', 'memories', 'conversations', 'messages']);
/** The import.json formats it reads (MIG-UP §2). */
const IMPORT_FORMATS = Object.freeze(['pf-v02-import/1']);
/**
 * Released export-v02.mjs digests accepted besides the copy shipped next to this script (MIG-EXP §8: the registry
 * holds at least the same Bundle's station/migrate-v02/export-v02.mjs). A release that changes export-v02.mjs appends
 * the previous release's digest here, so packages written by an older export kit keep importing.
 */
export const KNOWN_EXPORTER_SHAS = Object.freeze([
  '452bef50c5a81a5c69a227ba364ca656e2aa9559c86f086bfc0ce2b43cf6cf72', // dev.28
  '82dde5254e8a7a7826045054d9782c0b48afcaa1f07881f5606a6c022bd07aac', // dev.29, dev.30
  'b06a09adf9214ee509195ca5cdb54ccda2c50e6f31eb769858190300d2e14d9a', // dev.31
  '948c1446754565e320cc3e82d0b521027e9994d047ff2b948a9d9681f376fa0d', // rc.1
  '5f14d7fb9f2a4e590bd83a2c59976be23ef744256542d131c031cd035121b3bf', // rc.2
  '8efca66f724be8987eacc976db0da6ceacf2379b914afc2d4632d4a598cba7c5', // rc.3, rc.4.dev.1–dev.3
]);
const MAX_RATIO = 50;
const RATIO_FLOOR = 64 * 1024 * 1024;
const MAX_MANIFEST = 64 * 1024 * 1024;
const MAX_MEMORY = 1024 * 1024;
const SPACE_MARGIN = 256 * 1024 * 1024;
// A package from a v0.2.4 or v0.3.0-rc.1 AIHub carries the old work-item status words, a later one the new.
const OPEN = new Set(['queued', 'running', 'paused', 'blocked', 'draft', 'needs_owner', 'ready', 'parked', 'wrapping']);
/** Not started yet: queued in the old words, in preparation in the new. */
const NOT_STARTED = new Set(['queued', 'draft', 'needs_owner', 'ready']);
const ID_RE = /\b(?:wi|mem|wic)_[A-Za-z0-9]{12}\b/g;
const here = dirname(fileURLToPath(import.meta.url));

export class Refusal extends Error {
  constructor(code, detail, extra) {
    super(detail);
    this.code = code;
    this.extra = extra;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// small helpers

const sha256 = data => createHash('sha256').update(data).digest('hex');
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const tryJson = text => { try { return JSON.parse(text); } catch { return undefined; } };
const parseList = value => { const v = typeof value === 'string' ? tryJson(value) : value; return Array.isArray(v) ? v : []; };
const parseObject = value => { const v = typeof value === 'string' ? tryJson(value) : value; return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; };
const slugSafe = slug => String(slug).replace('#', '-').replace(/[^A-Za-z0-9._-]/g, '_');
const errno = error => error?.code;
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));
const stripUserinfo = url => { try { const u = new URL(url); u.username = ''; u.password = ''; return u.toString(); } catch { return String(url).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1'); } };
const mib = bytes => `${(bytes / 1048576).toFixed(1)} MiB`;
const hostOf = value => { try { return new URL(value).hostname.replace(/^\[|\]$/g, ''); } catch { return String(value ?? '').replace(/^[a-z]+:\/\//, '').split(/[/:]/)[0]; } };

export function fileSha(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
  } finally { closeSync(fd); }
  return hash.digest('hex');
}

function lstatOrNull(path) {
  try { return lstatSync(path); } catch (error) { if (errno(error) === 'ENOENT' || errno(error) === 'ENOTDIR') return null; throw error; }
}

function syncDir(dir) {
  try { const fd = openSync(dir, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* best effort */ }
}

/** Writes PATH atomically: tmp file, fsync, rename, fsync of the directory. */
function writeAtomic(path, data, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`;
  const fd = openSync(tmp, 'wx', mode);
  try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  syncDir(dirname(path));
}

/** True when REL is a plain relative POSIX path: no absolute path, no `.`/`..`/empty segment, no backslash or NUL. */
export function safeRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\') || isAbsolute(rel)) return false;
  return rel.split('/').every(part => part && part !== '.' && part !== '..');
}

/** Claude Code's project directory name for a cwd: the host's session import's rule (service/import-v02-sessions.ts). */
export function claudeProjectDir(cwd) {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= 200) return name;
  let hash = 0;
  for (let index = 0; index < cwd.length; index++) hash = (hash << 5) - hash + cwd.charCodeAt(index) | 0;
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

/** The package entry kinds of the harness items (MIG-EXP increment 6). */
const HARNESS_KINDS = new Set(['harness-memory', 'harness-rules', 'harness-skill']);
// Every name Pi reads its instructions from in ~/.pi/agent, in its order: it reads only the first that exists.
const PI_RULES = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'];

/**
 * Where a harness member lands, relative to this user's HOME (the harness home the host's session import and skill
 * links use): the Claude memory under the NEW workspace's project directory, the rules and skills at their places in
 * ~/.claude and ~/.pi/agent. Undefined for a path this importer does not know.
 */
function harnessTarget(workspace, path) {
  const rest = path.slice('harness/'.length);
  let rel;
  if (rest.startsWith('claude/memory/')) rel = `.claude/projects/${claudeProjectDir(workspace)}/memory/${rest.slice('claude/memory/'.length)}`;
  else if (rest === 'claude/AGENTS.md' || rest === 'claude/CLAUDE.md' || rest.startsWith('claude/skills/')) rel = `.claude/${rest.slice('claude/'.length)}`;
  else if (PI_RULES.includes(rest.slice('pi/'.length)) || rest.startsWith('pi/skills/')) rel = `.pi/agent/${rest.slice('pi/'.length)}`;
  return rel && safeRel(rel) ? rel : undefined;
}

/**
 * Where REL lands under ROOT, checked component by component without following links: missing / missing-parent (the
 * parts are created on write), file, other (a directory, link or special file at the path) or unsafe (a link or a
 * non-directory on the way) — nothing is ever written through a link.
 */
function targetState(root, rel) {
  const parts = rel.split('/');
  let path = root;
  for (let i = 0; i < parts.length - 1; i++) {
    path = join(path, parts[i]);
    const info = lstatOrNull(path);
    if (!info) return { kind: 'missing-parent', path: join(root, rel) };
    if (info.isSymbolicLink() || !info.isDirectory()) return { kind: 'unsafe', path: join(root, rel) };
  }
  const full = join(root, rel);
  const info = lstatOrNull(full);
  if (!info) return { kind: 'missing', path: full };
  if (info.isSymbolicLink() || !info.isFile()) return { kind: 'other', path: full };
  return { kind: 'file', path: full, size: info.size };
}

/** Creates the missing directories of REL's parent under ROOT; returns the ones it made, outermost first. */
function makeParents(root, rel) {
  const made = [];
  const parts = rel.split('/');
  let path = root;
  for (let i = 0; i < parts.length - 1; i++) {
    path = join(path, parts[i]);
    const info = lstatOrNull(path);
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Refusal('target-unsafe', `${relative(root, path)} is not a directory`);
      continue;
    }
    mkdirSync(path, { mode: 0o755 });
    made.push(relative(root, path));
  }
  return made;
}

/** Copies SRC to ROOT/REL through a temporary name (its exec bit kept); refuses to replace anything unless REPLACE. */
function placeFile(src, root, rel, { replace = false } = {}) {
  const made = makeParents(root, rel);
  const dest = join(root, rel);
  const tmp = join(dirname(dest), `.v02-${randomBytes(6).toString('hex')}`);
  copyFileSync(src, tmp);
  try {
    chmodSync(tmp, statSync(src).mode & 0o100 ? 0o755 : 0o644);
    const existing = lstatOrNull(dest);
    if (existing && (!replace || !existing.isFile())) throw new Refusal('target-appeared', `${rel} appeared during the import`);
    renameSync(tmp, dest);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return made;
}

function removeEmptyDirs(root, dirs) {
  for (const rel of [...dirs].reverse()) {
    try { rmdirSync(join(root, rel)); } catch { /* not empty or gone: kept */ }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// pf

function envelope(stderr) {
  const lines = String(stderr ?? '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const doc = tryJson(lines[i].trim());
    if (doc && typeof doc === 'object' && typeof doc.code === 'string' && /^[A-Z]+-\d{3}$/.test(doc.code)) return doc;
  }
}

/**
 * Runs pf without a shell: `--json` and the target's `--profile` go before the verb (both are pf's global flags);
 * `pf aihub …` takes neither (pf's main intercepts `aihub` as its first argument).
 */
function makePf({ bin, cwd, env }) {
  return function pf(args, { stdin, profile } = {}) {
    const argv = args[0] === 'aihub' ? args : ['--json', ...(profile ? ['--profile', profile] : []), ...args];
    const run = spawnSync(bin, argv, { cwd, env, input: stdin ?? '', encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
    if (run.error) throw new Refusal('pf-missing', `pf cannot be started (${run.error.code ?? run.error.message})`);
    const result = { exit: run.status, stdout: run.stdout, stderr: run.stderr, json: tryJson(run.stdout.trim()) };
    if (run.status !== 0) {
      const doc = envelope(run.stderr);
      result.code = doc?.code;
      result.reason = doc?.extra?.reason;
      result.detail = doc?.detail ?? (run.stderr.trim().split('\n').at(-1) || `exit ${run.status ?? run.signal}`);
    }
    return result;
  };
}

function pfOk(result, what) {
  if (result.exit === 0) return result.json;
  throw new Refusal('pf-failed', `${what}: ${result.code ? `${result.code}: ` : ''}${result.detail}`, { pfCode: result.code ?? null, exit: result.exit });
}

// ---------------------------------------------------------------------------------------------------------------
// package: one gzip member around a tar whose first member is manifest.json, then exactly manifest.entries in order
// (MIG-EXP §1). Type flags 0 and x only.

function parseHeader(block) {
  const str = (offset, length) => {
    const slice = block.subarray(offset, offset + length);
    const end = slice.indexOf(0);
    return (end < 0 ? slice : slice.subarray(0, end)).toString('utf8');
  };
  const num = (offset, length) => {
    if (block[offset] & 0x80) {
      let value = 0n;
      for (let i = offset + 1; i < offset + length; i++) value = (value << 8n) | BigInt(block[i]);
      return Number(value);
    }
    const text = str(offset, length).trim();
    return text ? Number.parseInt(text, 8) : 0;
  };
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : block[i];
  if (sum !== num(148, 8)) throw new Refusal('pkg-corrupt', 'tar header checksum mismatch');
  if (str(257, 6) !== 'ustar') throw new Refusal('pkg-corrupt', 'not a ustar header');
  const prefix = str(345, 155);
  const name = str(0, 100);
  return { name: prefix ? `${prefix}/${name}` : name, mode: num(100, 8), size: num(124, 12), type: String.fromCharCode(block[156] || 48) };
}

function parsePax(buf) {
  const out = {};
  let offset = 0;
  while (offset < buf.length) {
    const space = buf.indexOf(32, offset);
    if (space < 0) break;
    const length = Number.parseInt(buf.subarray(offset, space).toString(), 10);
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > buf.length) throw new Refusal('pkg-corrupt', 'bad pax record');
    const record = buf.subarray(space + 1, offset + length - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return out;
}

/** A Writable that unpacks tar bytes into DEST, checking every member against the manifest as it goes. */
class TarSink extends Writable {
  constructor({ dest, onManifest }) {
    super();
    Object.assign(this, { dest, onManifest });
    this.pending = Buffer.alloc(0);
    this.remaining = 0;
    this.pad = 0;
    this.member = null;
    this.zeros = 0;
    this.done = false;
    this.pax = null;
    this.entries = null;
    this.next = 0;
  }

  _write(chunk, _encoding, callback) {
    try { this.feed(chunk); callback(); } catch (error) { this.closeMember(); callback(error); }
  }

  _final(callback) {
    if (!this.done) return callback(new Refusal('pkg-truncated', 'the package ends before the tar end marker'));
    if (!this.entries) return callback(new Refusal('pkg-no-manifest', 'the package has no manifest.json'));
    if (this.next !== this.entries.length) {
      return callback(new Refusal('pkg-missing-member', `the manifest lists ${this.entries.length - this.next} missing member(s), first ${this.entries[this.next].path}`));
    }
    callback();
  }

  feed(chunk) {
    let offset = 0;
    while (offset < chunk.length && !this.done) {
      if (this.member) {
        const take = Math.min(this.remaining, chunk.length - offset);
        this.consume(chunk.subarray(offset, offset + take));
        offset += take;
        this.remaining -= take;
        if (this.remaining === 0) this.finishMember();
      } else if (this.pad) {
        const take = Math.min(this.pad, chunk.length - offset);
        offset += take;
        this.pad -= take;
      } else {
        const take = Math.min(512 - this.pending.length, chunk.length - offset);
        this.pending = Buffer.concat([this.pending, chunk.subarray(offset, offset + take)]);
        offset += take;
        if (this.pending.length === 512) {
          const block = this.pending;
          this.pending = Buffer.alloc(0);
          this.header(block);
        }
      }
    }
  }

  header(block) {
    if (block.every(byte => byte === 0)) {
      if (++this.zeros === 2) this.done = true;
      return;
    }
    if (this.zeros) throw new Refusal('pkg-corrupt', 'a lone zero block inside the tar');
    const head = parseHeader(block);
    if (head.type === 'x') {
      if (this.pax || head.size > 1024 * 1024) throw new Refusal('pkg-corrupt', 'bad pax extension header');
      this.pad = (512 - (head.size % 512)) % 512;
      this.startMember({ kind: 'pax', size: head.size, chunks: [] });
      return;
    }
    const path = this.pax?.path ?? head.name;
    const size = this.pax?.size !== undefined ? Number(this.pax.size) : head.size;
    this.pax = null;
    if (head.type !== '0') throw new Refusal('pkg-unsafe-member', `member ${JSON.stringify(path)} is not a regular file (type ${head.type})`);
    if (!safeRel(path)) throw new Refusal('pkg-unsafe-member', `unsafe path ${JSON.stringify(path)}`);
    if (head.mode & ~0o777) throw new Refusal('pkg-unsafe-member', `member ${path} has special mode bits`);
    if (!Number.isSafeInteger(size) || size < 0) throw new Refusal('pkg-corrupt', `bad size for ${path}`);
    this.pad = (512 - (size % 512)) % 512;
    if (!this.entries) {
      if (path !== 'manifest.json') throw new Refusal('pkg-no-manifest', 'the first member is not manifest.json');
      if (size > MAX_MANIFEST) throw new Refusal('pkg-corrupt', 'manifest.json is too large');
      this.startMember({ kind: 'manifest', size, chunks: [] });
      return;
    }
    const entry = this.entries[this.next];
    if (!entry) throw new Refusal('pkg-unlisted-member', `member ${path} is not in the manifest`);
    if (entry.path !== path) throw new Refusal('pkg-unlisted-member', `member ${path} is out of the manifest's order (expected ${entry.path})`);
    if (entry.size !== size) throw new Refusal('pkg-digest-mismatch', `member ${path} has ${size} bytes, the manifest says ${entry.size}`);
    this.next++;
    const file = join(this.dest, path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const fd = openSync(file, 'wx', head.mode & 0o111 ? 0o700 : 0o600);
    this.startMember({ kind: 'file', size, path, entry, fd, hash: createHash('sha256') });
  }

  startMember(member) {
    this.member = member;
    this.remaining = member.size;
    if (member.size === 0) this.finishMember();
  }

  consume(buf) {
    const member = this.member;
    if (member.kind === 'file') {
      member.hash.update(buf);
      writeSync(member.fd, buf);
    } else member.chunks.push(Buffer.from(buf));
  }

  finishMember() {
    const member = this.member;
    this.member = null;
    if (member.kind === 'file') {
      closeSync(member.fd);
      if (member.hash.digest('hex') !== member.entry.sha256) throw new Refusal('pkg-digest-mismatch', `member ${member.path} does not match its sha256`);
      return;
    }
    const data = Buffer.concat(member.chunks);
    if (member.kind === 'pax') this.pax = parsePax(data);
    else {
      const doc = tryJson(data.toString('utf8'));
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Refusal('pkg-bad-manifest', 'manifest.json is not a JSON object');
      writeFileSync(join(this.dest, 'manifest.json'), data, { mode: 0o600, flag: 'wx' });
      this.entries = [...this.onManifest(doc).entries.values()];
    }
  }

  closeMember() {
    if (this.member?.fd !== undefined) { try { closeSync(this.member.fd); } catch { /* already closed */ } }
  }
}

/** The exporter digests this importer accepts: the export-v02.mjs shipped beside it, plus released ones. */
export function acceptedExporters() {
  const shas = new Set(KNOWN_EXPORTER_SHAS);
  const sibling = join(here, 'export-v02.mjs');
  if (existsSync(sibling)) shas.add(fileSha(sibling));
  return shas;
}

/**
 * The manifest as this importer uses it. Only this function reads MIG-EXP's field names (manifest.schema.json);
 * everything else uses the normalized shape.
 */
export function normalizeManifest(doc, accepted = acceptedExporters()) {
  if (!FORMATS.includes(doc.format)) throw new Refusal('pkg-format', `unsupported package format ${JSON.stringify(doc.format)} (this importer reads ${FORMATS.join(', ')})`);
  const exporterSha = doc.exporter?.sha256;
  if (!accepted.has(exporterSha)) throw new Refusal('pkg-exporter', `the package was written by an export script this Bundle does not know (sha256 ${exporterSha ?? 'missing'})`);
  const source = doc.source ?? {};
  if (source.mode !== 'local' && source.mode !== 'external') throw new Refusal('pkg-bad-manifest', 'manifest source.mode must be local or external');
  if (typeof source.workspace !== 'string' || !isAbsolute(source.workspace)) throw new Refusal('pkg-bad-manifest', 'manifest source.workspace must be an absolute path');
  if (!Array.isArray(doc.entries)) throw new Refusal('pkg-bad-manifest', 'manifest entries must be a list');
  const entries = new Map();
  for (const entry of doc.entries) {
    if (!safeRel(entry?.path) || entry.path === 'manifest.json' || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
        !/^[a-f0-9]{64}$/.test(entry.sha256 ?? '') || typeof entry.kind !== 'string' || entries.has(entry.path)) {
      throw new Refusal('pkg-bad-manifest', `bad manifest entry ${JSON.stringify(entry?.path)}`);
    }
    entries.set(entry.path, { path: entry.path, size: entry.size, sha256: entry.sha256, kind: entry.kind });
  }
  const list = value => (Array.isArray(value) ? value : []);
  let records = null;
  if (doc.records && typeof doc.records === 'object') {
    if (!RECORD_FORMATS.includes(doc.records.format)) {
      throw new Refusal('pkg-records-format', `unsupported record format ${JSON.stringify(doc.records.format)} (this importer reads ${RECORD_FORMATS.join(', ')})`);
    }
    const files = {};
    let schema = null;
    for (const [name, path] of Object.entries(doc.records.files ?? {})) {
      if (name !== 'schema' && !RECORD_TABLES.includes(name)) continue; // a table this version does not import
      if (!entries.has(path)) throw new Refusal('pkg-bad-manifest', `records.files.${name} (${path}) is not a member`);
      if (name === 'schema') schema = path;
      else files[name] = path;
    }
    const counts = doc.records.counts && typeof doc.records.counts === 'object' ? doc.records.counts : {};
    records = { format: doc.records.format, files, counts, schema };
  }
  const ext = doc.externalWorkItems && typeof doc.externalWorkItems === 'object' ? doc.externalWorkItems : null;
  // v2 only: the environment snapshot member, the credentials by name, what was left out as rebuildable, scratch modes
  const version = doc.format === 'pf-v02-export/2' ? 2 : 1;
  const environment = version === 2 && typeof doc.environment === 'string' ? doc.environment : null;
  if (environment && !entries.has(environment)) throw new Refusal('pkg-bad-manifest', `environment (${environment}) is not a member`);
  // the host's rules for a declared credential (service/env-declaration.ts): a slug, one line of 1–200 characters
  const credentials = version === 2 ? list(doc.credentials).filter(c => /^[a-z0-9][a-z0-9-]{0,63}$/.test(c?.name ?? '') && typeof c.purpose === 'string'
    && !!c.purpose.trim() && c.purpose.length <= 200 && !/[\x00-\x1f\x7f]/.test(c.purpose))
    .map(c => ({ name: c.name, purpose: c.purpose, source: c.source === 'declared' ? 'declared' : 'found' })) : [];
  const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const rebuildable = version === 2 && doc.rebuildable && typeof doc.rebuildable === 'object' ? { files: count(doc.rebuildable.files), bytes: count(doc.rebuildable.bytes) } : null;
  const modes = version === 2 && doc.scratch?.modes && typeof doc.scratch.modes === 'object' ? doc.scratch.modes : {};
  return {
    format: doc.format,
    version,
    environment,
    credentials,
    rebuildable,
    exportId: doc.exportId ?? null,
    createdAt: doc.createdAt ?? null,
    exporter: { version: doc.exporter?.version ?? null, sha256: exporterSha },
    source: { mode: source.mode, project: source.project ?? null, server: source.server ?? null,
      serverHost: source.serverHost ?? (source.server ? hostOf(source.server) : null), pfVersion: source.pfVersion ?? null,
      workspace: source.workspace, home: source.home ?? null, environment: source.environment ?? source.kind ?? null,
      versions: source.versions && typeof source.versions === 'object' ? source.versions : null },
    totalBytes: [...entries.values()].reduce((sum, entry) => sum + entry.size, 0),
    entries,
    records,
    sessions: list(doc.sessions),
    capsules: list(doc.capsules),
    repos: list(doc.repos),
    excluded: list(doc.excluded),
    scratch: { offered: list(doc.scratch?.offered), selected: list(doc.scratch?.selected), docs: list(doc.scratch?.selected).filter(id => modes[id] === 'docs') },
    harness: { offered: list(doc.harness?.offered), selected: list(doc.harness?.selected) },
    categories: doc.selection?.categories && typeof doc.selection.categories === 'object' ? doc.selection.categories : null,
    // external mode: the work items the v0.2 machine held, as the export read them from the team AIHub (increment 2)
    externalWorkItems: ext ? { hubQueried: ext.hubQueried === true, items: list(ext.items).filter(i => typeof i?.workItemId === 'string')
      .map(i => ({ id: i.workItemId, slug: i.slug ?? i.workItemId, status: i.status ?? null, lane: i.lane ?? null, step: i.step ?? null, project: i.project ?? null })) } : null,
  };
}

/**
 * Where the package comes from, in words: a v0.2 workstation, a v0.2 bare-metal pf or a v0.3 host export (same
 * contract), its AIHub, and the versions it was exported at (manifest source.versions, MIG-EXP increment 4; a value the
 * export could not read is 未知). A bare-metal pf runs no image, components or Bundle: its pf version only.
 */
function originText(manifest) {
  const { environment, mode, pfVersion, serverHost, project } = manifest.source;
  const v = manifest.source.versions ?? {};
  const known = value => (value == null || value === '' ? '未知' : String(value));
  const v3 = environment === 'v0.3-host' || (!environment && /^0\.3/.test(pfVersion ?? ''));
  const hub = mode === 'local' ? '内置 AIHub' : `团队 AIHub（${serverHost ?? '?'}，项目 ${project ?? '?'}）`;
  if (environment === 'bare-metal') return `v0.2 裸机 pf 的导出，${hub}；pf ${known(pfVersion)}`;
  let parts;
  if (v3) {
    const base = [v.imageBaseLevel != null && `基础层 ${v.imageBaseLevel}`, v.imageStage0 != null && `stage0 ${v.imageStage0}`, v.imagePlatform].filter(Boolean);
    parts = [`镜像 ${known(v.image)}${base.length ? `（${base.join('，')}）` : ''}`, `Bundle ${known(v.bundle)}`, `pf ${known(pfVersion)}`];
  } else parts = [`镜像 ${known(v.image)}`, `组件 ${known(v.components)}`, `pf ${known(pfVersion)}`];
  return `${v3 ? 'v0.3 主机的导出' : 'v0.2 工作站的导出'}，${hub}；${parts.join('，')}`;
}

const CATEGORY = Object.freeze({ sessions: '会话', files: '工作空间文件', repos: '仓库里未推送的内容', workItems: '工单和评论', memories: '记忆',
  messages: '团队消息', capsules: '未完成工单的执行进度（capsule）' });

/**
 * What the package does not carry, in words the AI can repeat: the categories the user skipped at export
 * (manifest selection.categories false; null = not offered: external mode keeps them on the team AIHub) and the
 * scratch entries left out. Without a selection record, the categories with nothing in the package.
 */
function notCarried(manifest) {
  const out = [];
  if (manifest.categories) {
    for (const [key, label] of Object.entries(CATEGORY)) {
      if (manifest.categories[key] === false) out.push(`${label}（导出时选了不带）`);
      else if (manifest.categories[key] === null) out.push(`${label}（在团队 AIHub 上，不需要迁移）`);
    }
  } else {
    const kinds = new Set([...manifest.entries.values()].map(e => e.kind));
    if (!kinds.has('session')) out.push(CATEGORY.sessions);
    if (!kinds.has('file')) out.push(CATEGORY.files);
    if (!kinds.has('repo-bundle') && !kinds.has('repo-diff')) out.push(CATEGORY.repos);
    if (manifest.source.mode === 'local' && !manifest.records) out.push('工单、评论、记忆、团队消息（包里没有 AIHub 记录）');
    if (manifest.source.mode === 'local' && manifest.records && !kinds.has('capsule')) out.push(CATEGORY.capsules);
  }
  const skipped = manifest.scratch.offered.filter(id => !manifest.scratch.selected.includes(id));
  if (skipped.length) out.push(`scratch 里没选的 ${skipped.length} 项：${skipped.slice(0, 10).join('、')}${skipped.length > 10 ? ' …' : ''}`);
  if (manifest.scratch.docs.length) out.push(`scratch 里 ${manifest.scratch.docs.length} 项只带了文档：${manifest.scratch.docs.slice(0, 10).join('、')}${manifest.scratch.docs.length > 10 ? ' …' : ''}`);
  if (manifest.rebuildable?.files) out.push(`可重建的内容（依赖、构建产物、缓存、镜像和归档、日志等）${manifest.rebuildable.files} 个文件、${mib(manifest.rebuildable.bytes)} 自动排除，到新主机按仓库的环境声明重建`);
  if (manifest.version === 2 && manifest.repos.length) out.push('仓库只带了远端地址、分支和提交，以及远端没有的提交；其余从远端克隆');
  const harness = manifest.harness.offered.filter(id => !manifest.harness.selected.includes(id));
  if (harness.length) out.push(`本地记忆、规则和 skill 里没选的 ${harness.length} 项：${harness.slice(0, 10).join('、')}${harness.length > 10 ? ' …' : ''}`);
  return out;
}

/** Unpacks the package into <work>/pkg once; a complete unpack of the same file (size, mtime) is reused. */
export async function unpack(ctx) {
  const info = statSync(ctx.packagePath);
  const stamp = { size: info.size, mtimeMs: info.mtimeMs };
  const dir = join(ctx.work, 'pkg');
  const complete = existsSync(join(dir, '.complete')) ? tryJson(readFileSync(join(dir, '.complete'), 'utf8')) : undefined;
  if (complete?.sha256 === ctx.sha && complete.size === stamp.size && complete.mtimeMs === stamp.mtimeMs) {
    return { sha256: ctx.sha, dir, manifest: normalizeManifest(readJson(join(dir, 'manifest.json'))) };
  }
  mkdirSync(ctx.work, { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(ctx.work, '.unpack-'));
  let manifest;
  const hash = createHash('sha256');
  try {
    const source = createReadStream(ctx.packagePath);
    source.on('data', chunk => hash.update(chunk));
    const sink = new TarSink({ dest: tmp, onManifest: doc => {
      manifest = normalizeManifest(doc);
      // every member's size is checked against its entry, so the entries' sum bounds what lands on disk
      if (manifest.totalBytes > Math.max(RATIO_FLOOR, info.size * MAX_RATIO)) throw new Refusal('pkg-ratio', 'the package would expand beyond 50 times its size');
      const free = statfsSync(ctx.work);
      if (Number(free.bavail) * Number(free.bsize) < manifest.totalBytes + SPACE_MARGIN) throw new Refusal('no-space', `not enough disk space to unpack ${manifest.totalBytes} bytes`);
      return manifest;
    } });
    try { await pipeline(source, createGunzip(), sink); }
    catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal('pkg-corrupt', `the package cannot be read (${error.code ?? error.message})`);
    }
    if (hash.digest('hex') !== ctx.sha) throw new Refusal('pkg-digest-mismatch', 'the package does not match the sha256 the upload recorded');
    writeFileSync(join(tmp, '.complete'), JSON.stringify({ sha256: ctx.sha, ...stamp }), { mode: 0o600 });
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
    return { sha256: ctx.sha, dir, manifest };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// the AIHub records (owner 12-03 v4): JSON lines the export wrote, read here only — no database, no schema migration

/** records/schema.json (MIG-EXP increment 4): per file, its fields with type and nullability; null when absent. */
function readSchema(pkg) {
  const path = pkg.manifest.records?.schema;
  if (!path) return null;
  const doc = tryJson(readFileSync(join(pkg.dir, path), 'utf8'));
  if (!doc || typeof doc !== 'object' || typeof doc.files !== 'object') throw new Refusal('pkg-bad-records', `${path} is not a records schema`);
  if (doc.format !== pkg.manifest.records.format) throw new Refusal('pkg-records-format', `${path} describes ${JSON.stringify(doc.format)}, the manifest says ${pkg.manifest.records.format}`);
  return doc;
}

/** Does VALUE fit a schema.json type? A stored JSON column that was not valid JSON arrives as its text. */
function fitsType(type, value) {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'integer': return Number.isSafeInteger(value);
    case 'array': return Array.isArray(value) || typeof value === 'string';
    case 'object': return (value && typeof value === 'object' && !Array.isArray(value)) || typeof value === 'string';
    case 'string[]': return Array.isArray(value) && value.every(item => typeof item === 'string');
    default: return true; // json, or a type a later schema adds
  }
}

/**
 * A record file's rows, each checked against schema.json (a required field missing or null, a type that does not
 * fit; unknown fields are ignored) and for the fields the import itself relies on; a bad line names file and line.
 */
function readJsonl(pkg, name, need) {
  const path = pkg.manifest.records?.files[name];
  if (!path) return [];
  const fields = pkg.recordSchema ? pkg.recordSchema.files[name]?.fields : null;
  if (pkg.recordSchema && !Array.isArray(fields)) throw new Refusal('pkg-bad-records', `${pkg.manifest.records.schema} does not describe ${name} (${path})`);
  const rows = [];
  readFileSync(join(pkg.dir, path), 'utf8').split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    const row = tryJson(line);
    const where = `${path}:${index + 1}`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Refusal('pkg-bad-records', `${where}: not a JSON object`);
    for (const field of fields ?? []) {
      const value = row[field.name];
      if (value === undefined || value === null) {
        if (!field.nullable) throw new Refusal('pkg-bad-records', `${where}: required field ${field.name} is missing`);
      } else if (!fitsType(field.type, value)) throw new Refusal('pkg-bad-records', `${where}: field ${field.name} is not ${field.type}`);
    }
    const missing = need.filter(([field, ok]) => !ok(row[field])).map(([field]) => field);
    if (missing.length) throw new Refusal('pkg-bad-records', `${where}: missing or invalid ${missing.join(', ')}`);
    rows.push(row);
  });
  const expected = pkg.manifest.records.counts?.[name];
  if (Number.isSafeInteger(expected) && expected !== rows.length) throw new Refusal('pkg-bad-records', `${path}: ${rows.length} records, records.counts says ${expected}`);
  return rows;
}

const str = v => typeof v === 'string' && v.length > 0;
const strOrNull = v => v == null || typeof v === 'string';
const int = v => Number.isSafeInteger(v);

/**
 * The records in the shape the plan reads (the v0.2.4 rows: projects by name, JSON columns as values). Only this
 * function knows the record field names (MIG-EXP increment 3); a category the user did not export has no file.
 */
export function readRecords(pkg) {
  pkg.recordSchema = readSchema(pkg);
  const projects = readJsonl(pkg, 'projects', [['name', str]]);
  const workItems = readJsonl(pkg, 'workItems', [['id', v => str(v) && v.startsWith('wi_')], ['project', str], ['seq', int], ['goal', str], ['status', str],
    ['created_at', str], ['updated_at', str]]);
  const memories = readJsonl(pkg, 'memories', [['id', v => str(v) && v.startsWith('mem_')], ['project', str], ['type', str], ['visibility', str], ['owner_user_id', str]]);
  const names = new Map(projects.map(p => [p.name, p]));
  for (const row of [...workItems, ...memories]) if (!names.has(row.project)) names.set(row.project, { name: row.project, repos: [] });
  const conversations = readJsonl(pkg, 'conversations', [['id', str]]);
  const users = readJsonl(pkg, 'users', [['id', str], ['display_name', strOrNull]]);
  const source = pkg.recordSchema?.source ?? null;
  return {
    recordsSource: source ? { environment: source.environment ?? null, tables: Object.keys(source.tables ?? {}), schemaVersions: source.schemaVersions ?? null } : null,
    users: new Map(users.filter(u => str(u.display_name)).map(u => [u.id, u.display_name])),
    projects: [...names.values()].map(p => ({ id: p.name, name: p.name, repos: p.repos ?? [] })),
    workItems: workItems.map(w => ({ ...w, project_id: w.project, priority: w.priority ?? 'normal', labels: w.labels ?? [], attrs: w.attrs ?? {} })),
    deps: readJsonl(pkg, 'dependencies', [['blocking_wi_id', str], ['blocked_wi_id', str], ['kind', str]]),
    comments: readJsonl(pkg, 'comments', [['id', str], ['work_item_id', str], ['body', v => typeof v === 'string'], ['author', str]]),
    events: readJsonl(pkg, 'events', [['work_item_id', str], ['event_type', str]]).map(e => ({ ...e, payload: typeof e.payload === 'string' ? e.payload : JSON.stringify(e.payload ?? {}) })),
    notes: readJsonl(pkg, 'notes', [['id', str], ['work_item_id', str], ['kind', str], ['title', str], ['state', str], ['noted_at', str]]),
    memories: memories.map(m => ({ ...m, project_id: m.project, content: m.content ?? m.body ?? '', tags: m.tags ?? [], related: m.related ?? [] })),
    conversations,
    members: conversations.flatMap(c => (Array.isArray(c.members) ? c.members : []).map(user => ({ conversation_id: c.id, user_id: user }))),
    messages: readJsonl(pkg, 'messages', [['conversation_id', str], ['sender_id', str], ['text', v => typeof v === 'string'], ['reply_to', strOrNull]]),
  };
}

/** The memory body of a stored document: its leading frontmatter block dropped (AIHub memory/authority.go). */
export function memoryBody(content) {
  const text = content ?? '';
  if (!text.startsWith('---\n')) return text;
  const index = text.indexOf('\n---', 4);
  if (index < 0) return text;
  const rest = text.slice(index + 4);
  if (rest && rest[0] !== '\n' && rest[0] !== '\r') return text;
  return rest.replace(/^\r?\n/, '');
}

// ---------------------------------------------------------------------------------------------------------------
// capsules: what a chain bundle says about where its work item stopped (preview only; G1 decides at submit)

/**
 * capsule.json and runtime-state/execution.json at the bundle's refs/heads/main, read through a private bare repo
 * (git index-pack of the bundle's pack, hooks off); undefined when git cannot read them (a thin pack, say).
 */
export function readCapsuleBundle(bundle, tmpRoot) {
  const fd = openSync(bundle, 'r');
  const tmp = mkdtempSync(join(tmpRoot, '.capsule-'));
  try {
    const head = Buffer.alloc(256 * 1024);
    const n = readSync(fd, head, 0, head.length, 0);
    const end = head.subarray(0, n).indexOf('\n\n');
    if (end < 0) return;
    const lines = head.subarray(0, end).toString('utf8').split('\n');
    if (!/^# v[23] git bundle$/.test(lines[0])) return;
    const main = lines.find(line => / refs\/heads\/main$/.test(line))?.split(' ')[0];
    if (!/^[a-f0-9]{40,64}$/.test(main ?? '')) return;
    readSync(fd, Buffer.alloc(end + 2), 0, end + 2, null); // the child reads the pack from here on
    if (spawnSync('git', ['init', '--quiet', '--bare', tmp]).status !== 0) return;
    const indexed = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', tmp, 'index-pack', '--stdin', '--fix-thin'], { stdio: [fd, 'pipe', 'pipe'] });
    if (indexed.status !== 0) return;
    const show = path => {
      const run = spawnSync('git', ['-C', tmp, 'cat-file', 'blob', `${main}:${path}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return run.status === 0 ? tryJson(run.stdout) : undefined;
    };
    const capsule = show('capsule.json');
    if (!capsule) return;
    return { head: main, capsule, execution: show('runtime-state/execution.json') ?? null };
  } finally {
    closeSync(fd);
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// the plan: what goes where (MIG02c §2), computed the same way by inspect and apply

/** Orders ITEMS so each comes after the ones EDGES(item) names inside the set; a cycle's closing edges are reported. */
export function topoOrder(items, idOf, edgesOf) {
  const byId = new Map(items.map(item => [idOf(item), item]));
  const state = new Map();
  const order = [];
  const cut = [];
  const visit = item => {
    const id = idOf(item);
    if (state.get(id)) return;
    state.set(id, 'active');
    for (const next of edgesOf(item)) {
      if (!byId.has(next)) continue;
      if (state.get(next) === 'active') { cut.push([id, next]); continue; }
      visit(byId.get(next));
    }
    state.set(id, 'done');
    order.push(item);
  };
  for (const item of items) visit(item);
  return { order, cut };
}

function groupBy(rows, key) {
  const map = new Map();
  for (const row of rows) {
    const k = key(row);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(row);
  }
  return map;
}

export function buildPlan(ctx, pkg, data) {
  const manifest = pkg.manifest;
  const plan = { files: [], scratch: [], harness: [], sessions: manifest.sessions, repos: manifest.repos, workItems: [], closed: [], allWorkItems: [], repoUrls: {},
    comments: [], memories: [], otherMemories: [], conversations: [], capsules: [], deps: [], cycles: [],
    commentsByWi: new Map(), eventsByWi: new Map(), notesByWi: new Map(), depsByWi: new Map(), projectName: new Map(), sourceProject: manifest.source.project, who: id => id ?? '—' };
  for (const entry of manifest.entries.values()) {
    if (entry.kind === 'file' && entry.path.startsWith('files/')) {
      const rel = entry.path.slice('files/'.length);
      if (rel.split('/')[0] === 'v02-import') continue;
      const state = targetState(ctx.workspace, rel);
      let status = 'new';
      if (state.kind === 'unsafe' || state.kind === 'other') status = 'conflict';
      else if (state.kind === 'file') status = state.size === entry.size && fileSha(state.path) === entry.sha256 ? 'same' : 'conflict';
      plan.files.push({ rel, entry, status, conflict: status === 'conflict' ? (state.kind === 'file' ? 'differs' : 'not-a-file') : undefined,
        existingSize: state.kind === 'file' ? state.size : undefined });
    } else if (entry.kind === 'scratch' && entry.path.startsWith('scratch/')) plan.scratch.push(entry);
    else if (HARNESS_KINDS.has(entry.kind) && entry.path.startsWith('harness/')) {
      const rel = harnessTarget(ctx.workspace, entry.path);
      if (!rel) continue;
      // new / same / v02 (ours lands beside the existing one) / blocked (a link or non-directory on the way: never written through)
      const state = targetState(ctx.home, rel);
      const status = state.kind === 'missing' || state.kind === 'missing-parent' ? 'new' : state.kind !== 'file' ? 'blocked'
        : state.size === entry.size && fileSha(state.path) === entry.sha256 ? 'same' : 'v02';
      plan.harness.push({ rel, entry, status });
    }
  }
  // A host with Pi instructions of its own keeps reading them: ours all land beside as .v02, since one placed under a
  // name Pi reads first would replace them. A file identical to one of ours is not the host's own: a resumed import
  // placed it (on a case-insensitive disk under any spelling of its name).
  const piRules = plan.harness.filter(item => item.entry.kind === 'harness-rules' && item.entry.path.startsWith('harness/pi/'));
  const ours = new Set(piRules.map(item => item.entry.sha256));
  const hostOwn = PI_RULES.some(name => {
    const state = targetState(ctx.home, `.pi/agent/${name}`);
    if (state.kind === 'missing' || state.kind === 'missing-parent') return false;
    return !(state.kind === 'file' && ours.has(fileSha(state.path)));
  });
  if (hostOwn) for (const item of piRules) if (item.status === 'new') item.status = 'v02';
  if (!data) return plan;
  // an author as the body shows it: the v0.2 display name with the user id beside it (users records), else the id
  plan.who = id => (id && data.users?.get(id) ? `${data.users.get(id)}（${id}）` : id ?? '—');
  const projectName = new Map(data.projects.map(p => [p.id, p.name]));
  const slugOf = wi => `${projectName.get(wi.project_id) ?? wi.project_id}#${wi.seq}`;
  plan.repoUrls = {};
  for (const p of [...data.projects].sort((a, b) => (b.name === plan.sourceProject) - (a.name === plan.sourceProject))) {
    for (const r of parseList(p.repos)) if (typeof r?.name === 'string' && typeof r.url === 'string' && !(r.name in plan.repoUrls)) plan.repoUrls[r.name] = stripUserinfo(r.url);
  }
  const sourceIds = new Set(data.projects.filter(p => p.name === plan.sourceProject).map(p => p.id));
  const all = data.workItems.map(wi => ({ ...wi, slug: slugOf(wi), labels: parseList(wi.labels).filter(l => typeof l === 'string'),
    attrs: parseObject(wi.attrs), repos: parseList(wi.repo_inventory).map(r => r?.name).filter(Boolean) }));
  const open = all.filter(wi => sourceIds.has(wi.project_id) && OPEN.has(wi.status));
  const openIds = new Set(open.map(wi => wi.id));
  // parents first (one level deep); a parent left behind (closed, other project) is dropped and noted
  plan.workItems = topoOrder(open, wi => wi.id, wi => (wi.parent_id && openIds.has(wi.parent_id) ? [wi.parent_id] : [])).order;
  plan.allWorkItems = all;
  plan.byId = new Map(all.map(wi => [wi.id, wi]));
  plan.closed = all.filter(wi => !openIds.has(wi.id));
  plan.deps = data.deps.filter(d => d.kind === 'blocks' && openIds.has(d.blocked_wi_id) && openIds.has(d.blocking_wi_id));
  plan.comments = data.comments.filter(c => openIds.has(c.work_item_id));
  plan.commentsByWi = groupBy(data.comments, c => c.work_item_id);
  plan.eventsByWi = groupBy(data.events, e => e.work_item_id);
  plan.notesByWi = groupBy(data.notes, n => n.work_item_id);
  plan.notes = data.notes.filter(n => openIds.has(n.work_item_id));
  plan.depsByWi = groupBy(data.deps, d => d.blocked_wi_id);
  const memories = data.memories.map(m => ({ ...m, tags: parseList(m.tags).filter(t => typeof t === 'string'), related: parseList(m.related).filter(r => typeof r === 'string') }));
  const mine = memories.filter(m => sourceIds.has(m.project_id));
  const { order, cut } = topoOrder(mine, m => m.id, m => m.related);
  plan.memories = order;
  plan.cycles = cut;
  plan.otherMemories = memories.filter(m => !sourceIds.has(m.project_id));
  plan.conversations = data.conversations.map(c => ({ ...c, members: data.members.filter(m => m.conversation_id === c.id).map(m => m.user_id),
    messages: data.messages.filter(m => m.conversation_id === c.id) }));
  plan.projectName = projectName;
  const capsuleOf = new Map(manifest.capsules.map(c => [c.workItemId, c]));
  plan.capsules = open.filter(wi => capsuleOf.has(wi.id) && manifest.entries.has(capsuleOf.get(wi.id).path)).map(wi => ({ wi, capsule: capsuleOf.get(wi.id) }));
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------
// id map and reference rewriting (MIG02c §2: only wi_…, mem_…, <project>#<n> the map holds)

class IdMap {
  constructor(sourceProject) {
    this.ids = new Map();
    this.slugs = new Map();
    this.slugRe = sourceProject ? new RegExp(`(?<![\\w#-])${sourceProject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}#\\d+\\b`, 'g') : null;
  }

  set(oldId, newId, oldSlug, newSlug) {
    if (oldId && newId) this.ids.set(oldId, newId);
    if (oldSlug && newSlug) this.slugs.set(oldSlug, newSlug);
  }

  rewrite(text) {
    if (!text) return text ?? '';
    let out = text.replace(ID_RE, id => this.ids.get(id) ?? id);
    if (this.slugRe) out = out.replace(this.slugRe, slug => this.slugs.get(slug) ?? slug);
    return out;
  }

  /** The references in TEXT among WANTED (old ids and slugs this import maps) that are not mapped yet. */
  pending(text, wanted) {
    const refs = new Set([...(text ?? '').matchAll(ID_RE)].map(m => m[0]));
    if (this.slugRe) for (const m of (text ?? '').matchAll(this.slugRe)) refs.add(m[0]);
    return [...refs].filter(ref => wanted.has(ref) && !this.ids.has(ref) && !this.slugs.has(ref));
  }

  toJSON() {
    return { ids: Object.fromEntries(this.ids), slugs: Object.fromEntries(this.slugs) };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// journal: <state>/imports/<importId>/journal.jsonl (one record per transition, fsynced) + import-state.json (atomic)

class Journal {
  constructor(dir) {
    this.dir = dir;
    this.file = join(dir, 'journal.jsonl');
    this.stateFile = join(dir, 'import-state.json');
    this.state = existsSync(this.stateFile) ? readJson(this.stateFile) : null;
    this.items = new Map();
    if (existsSync(this.file)) {
      for (const line of readFileSync(this.file, 'utf8').split('\n')) {
        const record = tryJson(line);
        if (!record?.key) continue; // a torn last line from a crash is dropped
        this.items.set(record.key, { ...this.items.get(record.key), ...record });
      }
    }
  }

  saveState(patch) {
    this.state = { ...this.state, ...patch };
    writeAtomic(this.stateFile, JSON.stringify(this.state, null, 2));
  }

  record(key, patch) {
    const item = { ...this.items.get(key), ...patch, key };
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const fd = openSync(this.file, 'a', 0o600);
    try { writeSync(fd, `${JSON.stringify({ key, ...patch })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    this.items.delete(key); // re-insert: Map order is the order of the last write, which undo reverses
    this.items.set(key, item);
    return item;
  }

  /** Starts a new round (after an undo): the old records move to journal-<n>.jsonl. */
  rotate(round) {
    if (existsSync(this.file)) renameSync(this.file, join(this.dir, `journal-${round}.jsonl`));
    this.items = new Map();
  }

  /**
   * One journaled action. A done item is skipped; an item a crash left at intent is first VERIFYed (did it happen after
   * all?) and only redone when it did not; RUN returns what the record keeps (new id, sha, …).
   */
  async act(kind, key, run, verify) {
    let item = this.items.get(key);
    if (item?.state === 'done') return item;
    if (item?.state === 'intent' && verify) {
      const found = await verify(item);
      if (found) return this.record(key, { ...found, state: 'done' });
    }
    if (item?.state !== 'intent') item = this.record(key, { kind, state: 'intent', at: new Date().toISOString() });
    const result = await run(item);
    return this.record(key, { ...result, state: 'done' });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// context

/** Reads import.json (MIG-UP §2) and answers what every command needs. Its field names live here only. */
export function loadContext(importPath, env = process.env) {
  if (!importPath) throw new Refusal('usage', 'usage: import-v02.mjs <inspect|apply|undo> <import.json> [--decisions <file>]');
  let doc;
  try { doc = readJson(importPath); } catch (error) { throw new Refusal('import-json', `cannot read ${importPath}: ${error.message}`); }
  if (!IMPORT_FORMATS.includes(doc.format)) throw new Refusal('import-json', `import.json format ${JSON.stringify(doc.format)} is not ${IMPORT_FORMATS.join(', ')}`);
  const importId = doc.importId;
  if (!/^[a-f0-9]{64}$/.test(importId ?? '') || doc.package?.sha256 !== importId) throw new Refusal('import-json', 'import.json: importId must be the package sha256');
  const wsPath = doc.workspace?.path;
  if (typeof wsPath !== 'string' || !isAbsolute(wsPath)) throw new Refusal('import-json', 'import.json: workspace.path must be an absolute path');
  const workspace = realpathSync(wsPath);
  if (!safeRel(doc.dir ?? '') || !safeRel(doc.package?.path ?? '')) throw new Refusal('import-json', 'import.json: dir and package.path must be workspace-relative paths');
  const packagePath = join(workspace, doc.package.path);
  if (!lstatOrNull(packagePath)?.isFile()) throw new Refusal('import-json', `import.json: package ${doc.package.path} is not a file`);
  const tokenFile = doc.token;
  if (typeof tokenFile !== 'string' || !isAbsolute(tokenFile) || basename(dirname(tokenFile)) !== importId) {
    throw new Refusal('import-json', 'import.json: token must be <state>/imports/<importId>/token');
  }
  const work = dirname(tokenFile);
  const ctx = {
    importPath: resolve(importPath), importId, sha: importId, pkg8: importId.slice(0, 8), workspace, packagePath, tokenFile, work, home: resolve(env.HOME || homedir()),
    state: resolve(work, '..', '..'), outRel: doc.dir, out: join(workspace, doc.dir),
    bindingsSnapshot: Array.isArray(doc.bindings) ? doc.bindings : null, pfBin: env.IMPORT_V02_PF || 'pf', env,
  };
  ctx.pf = makePf({ bin: ctx.pfBin, cwd: workspace, env });
  ctx.journal = new Journal(work);
  return ctx;
}

async function load(ctx) {
  const pkg = await unpack(ctx);
  ctx.pkg = pkg;
  const data = pkg.manifest.source.mode === 'local' && pkg.manifest.records ? readRecords(pkg) : null;
  return { pkg, data, plan: buildPlan(ctx, pkg, data) };
}

// ---------------------------------------------------------------------------------------------------------------
// target binding: the (Cell, project) this import writes to, verified with pf (import.json's bindings are a snapshot)

/** Every (profile, server, project) pf maps to this workspace: `pf cell list`, then each Cell's `config list`. */
function bindings(ctx) {
  const list = ctx.pf(['cell', 'list']);
  if (list.exit !== 0 || !Array.isArray(list.json?.profiles)) return { error: `pf cell list: ${list.code ?? ''} ${list.detail ?? 'no answer'}`.trim(), candidates: [] };
  const candidates = [];
  for (const row of list.json.profiles) {
    if (!row || typeof row.profile !== 'string' || row.state === 'removed' || row.state === 'invalid') continue;
    const config = ctx.pf(['config', 'list'], { profile: row.profile });
    if (config.exit !== 0 || !Array.isArray(config.json?.items)) continue;
    for (const item of config.json.items) {
      const path = item?.section === true && typeof item.key === 'string' ? /^\[workspace\."(.+)"\]$/.exec(item.key)?.[1] : undefined;
      if (!path || !isAbsolute(path) || resolve(path) !== ctx.workspace) continue;
      for (const project of String(item.value ?? '').split(',').map(p => p.trim()).filter(Boolean)) {
        candidates.push({ profile: row.profile, server: row.server ?? null, project });
      }
    }
  }
  return { candidates };
}

/**
 * The target and the binding problems. local: the one candidate, or the one decisions.target names; external: the
 * candidate on the v0.2 server and project (only the resume list needs it).
 */
function chooseTarget(ctx, manifest, decisions) {
  const { candidates, error } = bindings(ctx);
  const problems = [];
  if (error) problems.push({ code: 'unverified', detail: `读不到工作空间的绑定（${error}）。` });
  let target = null;
  const wanted = decisions?.target;
  if (wanted) {
    target = candidates.find(c => c.profile === wanted.profile && c.project === wanted.project) ?? null;
    if (!target) problems.push({ code: 'target-unknown', detail: `decisions.target ${wanted.profile}/${wanted.project} 不是这个工作空间绑定的项目。` });
  } else if (manifest.source.mode === 'external') {
    const same = candidates.filter(c => c.project === manifest.source.project && hostOf(c.server) === manifest.source.serverHost);
    target = same.length === 1 ? same[0] : null;
  } else if (candidates.length === 1) target = candidates[0];
  if (!error && !candidates.length) problems.push({ code: 'unbound', detail: '工作空间没有绑定 AIHub 项目：请先在设置里给这个工作空间绑定项目，再重新运行导入。' });
  else if (!target && !wanted && manifest.source.mode === 'local') problems.push({ code: 'target-required', detail: '工作空间绑定了多个项目：请用户选一个，写进 decisions.json 的 target。' });
  if (manifest.source.mode === 'external' && !target && candidates.length) {
    problems.push({ code: 'server-mismatch', detail: `v0.2 用的是 ${manifest.source.serverHost ?? '?'} 上的项目 ${manifest.source.project ?? '?'}，这个工作空间没有绑定它；续跑需要绑定同一个 AIHub 和项目。` });
  }
  if (manifest.source.mode === 'external' && target && wanted && (target.project !== manifest.source.project || hostOf(target.server) !== manifest.source.serverHost)) {
    problems.push({ code: 'server-mismatch', detail: '选中的目标不是 v0.2 用的那个 AIHub 和项目；续跑需要同一个。' });
  }
  return { ok: problems.length === 0, target, candidates, problems };
}

function whoami(ctx, profile) {
  const me = pfOk(ctx.pf(['whoami'], { profile }), 'pf whoami');
  if (!me?.id) throw new Refusal('pf-failed', 'pf whoami answered no user id');
  return me;
}

/**
 * The machine id PROFILE's daemon heartbeats with, or null when it does not answer. Read from the daemon: `pf config
 * get machine_id` sees only the Cell file, where a Cell added in 设置 → AIHub has none (its id is the hostname default).
 */
function hostMachine(ctx, profile) {
  const status = ctx.pf(['ops', 'status'], { profile });
  const id = status.exit === 0 ? status.json?.machine_id : undefined;
  return typeof id === 'string' && id !== '' ? id : null;
}

/** Project repos of TARGET (name → {url, description}), or null when pf cannot tell. */
function projectRepos(ctx, target) {
  const shown = ctx.pf(['projects', 'get', target.project], { profile: target.profile });
  return shown.exit === 0
    ? new Map(parseList(shown.json?.repos).filter(r => typeof r?.name === 'string')
      .map(r => [r.name, { url: r.url ?? '', description: typeof r.description === 'string' ? r.description : '' }]))
    : null;
}

/** A word for sh: single-quoted, each ' written as '\''. */
const shWord = s => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * The fix for repos a capsule needs that the target project lacks (MIG-G1 §1: else the claim answers DAEMON-507 and
 * the work item goes blocked): `pf projects patch --repos-json` replaces the whole list, so the command names the
 * project's current repos too, each with its description (`--repos` would drop them, and cannot spell a URL with a
 * comma); the missing ones take their v0.2 URL (userinfo dropped) when the package knows it.
 */
function repoFix(target, repos, missing, urls) {
  const list = [...(repos ?? new Map())].map(([name, r]) => (r.description ? { name, url: r.url, description: r.description } : { name, url: r.url }));
  const add = missing.map(name => ({ name, url: urls?.[name] ?? null }));
  const json = JSON.stringify([...list, ...add.map(r => ({ name: r.name, url: r.url ?? '<url>' }))]);
  const command = `pf --profile ${target.profile} projects patch ${target.project} --repos-json ${shWord(json)}`;
  return { missing: add, command };
}

/** capsule.json + execution.json of each capsule in the package (preview only; G1 decides at submit). */
function capsuleInfos(ctx, pkg, plan) {
  return new Map(plan.capsules.map(({ wi, capsule }) => [wi.id, readCapsuleBundle(join(pkg.dir, capsule.path), ctx.work)]));
}

/**
 * Can this work item resume here (MIG02c §3 step 3, MIG-G1 §8)? The capsule's lane installed, every step of its
 * execution.json in that lane, the target project carrying the capsule's repos. G1 checks the same at submit.
 */
function resumeCheck(ctx, entry, info, laneCache, repos) {
  if (!info) return { resumable: null, reason: '预览读不出 capsule 的进度，提交时由 pf 核对（可能续跑不了）' };
  const lane = info.capsule.bundle_name || entry.lane;
  if (!lane) return { resumable: false, reason: 'capsule 没有记录 lane' };
  if (!laneCache.has(lane)) {
    const shown = ctx.pf(['workflows', 'show', lane, '--cwd', ctx.workspace]);
    laneCache.set(lane, shown.exit === 0 && shown.json?.ok !== false ? new Set((shown.json?.steps ?? []).map(s => s.id)) : { error: shown.detail ?? 'not installed' });
  }
  const steps = laneCache.get(lane);
  const step = info.execution?.current_step || null;
  if (!(steps instanceof Set)) return { resumable: false, lane, step, reason: `本机没有可用的 lane ${lane}（${steps.error}）` };
  const wanted = Object.keys(info.execution?.steps ?? {});
  const missing = wanted.filter(id => !steps.has(id));
  if (missing.length) return { resumable: false, lane, step, reason: `本机的 lane ${lane} 没有步骤 ${missing.join(', ')}` };
  const needRepos = Object.keys(info.capsule.repos ?? {});
  const done = Object.entries(info.execution?.steps ?? {}).filter(([, s]) => s?.status === 'done').map(([id]) => id);
  const lacking = repos ? needRepos.filter(name => !repos.has(name)) : [];
  if (lacking.length) return { resumable: false, lane, step, done, needRepos, missingRepos: lacking, reason: `目标项目缺少仓库 ${lacking.join(', ')}（先把它们加进项目，再续跑）` };
  return { resumable: true, lane, step, done, needRepos };
}

/** external mode: the target project's work items the v0.2 workstation left paused or parked under this user. */
function externalCandidates(ctx, target, me) {
  const rows = [];
  for (const status of ['paused', 'parked']) {
    // every page: pf takes --limit 1..200 and continues with --after the previous page's next_cursor ("" = the last)
    const seen = new Set();
    let after = '';
    do {
      const argv = ['queue', '--project', target.project, '--status', status, '--summary', '--limit', '200', ...(after ? ['--after', after] : [])];
      const listed = ctx.pf(argv, { profile: target.profile });
      if (listed.exit !== 0) throw new Refusal('pf-failed', `pf queue --status ${status}: ${listed.code ?? ''} ${listed.detail}`.trim());
      for (const row of listed.json?.items ?? []) rows.push(row);
      seen.add(after);
      after = listed.json?.next_cursor ?? '';
    } while (after !== '' && !seen.has(after));
  }
  // the summary rows carry no assignee: read each candidate's record for it
  return rows.filter(row => row.session_fingerprint).flatMap(row => {
    const shown = ctx.pf(['file', 'show', row.id], { profile: target.profile });
    return shown.exit === 0 && shown.json?.assignee === me ? [{ id: row.id, slug: row.slug, goal: row.goal, status: row.status, lane: row.bundle_name ?? null }] : [];
  });
}

/** external mode's resume candidates: the package's list; the team AIHub is asked only when the export could not. */
function externalRows(ctx, manifest, target, me) {
  const ext = manifest.externalWorkItems;
  const listed = ext?.items ?? [];
  if (ext?.hubQueried) return listed;
  return [...listed, ...externalCandidates(ctx, target, me).filter(found => !listed.some(item => item.id === found.id))];
}

function conflicts(ctx, plan) {
  return plan.files.filter(f => f.status === 'conflict' && !ctx.journal.items.has(`file:${f.rel}`))
    .map(f => ({ path: f.rel, kind: f.conflict, existingSize: f.existingSize ?? null, newSize: f.entry.size,
      choices: f.conflict === 'differs' ? ['keep', 'v02', 'overwrite'] : ['keep', 'v02'] }));
}

function readDecisions(path) {
  if (!path) return { files: {}, default: null, target: null };
  let doc;
  try { doc = readJson(path); } catch (error) { throw new Refusal('decisions', `cannot read ${path}: ${error.message}`); }
  const files = doc.files && typeof doc.files === 'object' ? doc.files : {};
  for (const [rel, choice] of Object.entries(files)) {
    if (!['keep', 'v02', 'overwrite'].includes(choice)) throw new Refusal('decisions', `decision for ${rel} must be keep, v02 or overwrite`);
  }
  if (doc.default != null && !['keep', 'v02'].includes(doc.default)) throw new Refusal('decisions', 'default must be keep or v02');
  const target = doc.target && typeof doc.target.profile === 'string' && typeof doc.target.project === 'string' ? { profile: doc.target.profile, project: doc.target.project } : null;
  return { files, default: doc.default ?? null, target };
}

// ---------------------------------------------------------------------------------------------------------------
// inspect

export async function inspect(ctx, decisionsPath) {
  const decisions = readDecisions(decisionsPath);
  if (ctx.journal.state?.status === 'done') {
    return { ok: true, command: 'inspect', importId: ctx.importId, already: 'done', result: ctx.journal.state.result ?? null };
  }
  const { pkg, data, plan } = await load(ctx);
  const manifest = pkg.manifest;
  const binding = chooseTarget(ctx, manifest, decisions);
  const resume = [];
  let fix = null;
  if (data) {
    const laneCache = new Map();
    const repos = binding.target ? projectRepos(ctx, binding.target) : null;
    const infos = capsuleInfos(ctx, pkg, plan);
    for (const wi of plan.workItems) {
      const entry = plan.capsules.find(c => c.wi.id === wi.id)?.capsule;
      const check = entry ? resumeCheck(ctx, entry, infos.get(wi.id), laneCache, repos)
        : { resumable: false, reason: NOT_STARTED.has(wi.status) ? 'v0.2 里还没开始执行，没有可续跑的进度' : '包里没有它的 capsule（导出前没有 pause）' };
      resume.push({ slug: wi.slug, goal: wi.goal, status: wi.status, mode: 'adopt', ...check });
    }
    const missing = [...new Set(resume.flatMap(r => r.missingRepos ?? []))];
    if (missing.length && binding.target) fix = repoFix(binding.target, repos, missing, plan.repoUrls);
  } else if (manifest.source.mode === 'external' && binding.target) {
    const me = whoami(ctx, binding.target.profile).id;
    for (const wi of externalRows(ctx, manifest, binding.target, me)) {
      resume.push({ slug: wi.slug, id: wi.id, goal: wi.goal ?? null, status: wi.status ?? null, lane: wi.lane ?? null, step: wi.step ?? null, mode: 'end-session', resumable: true });
    }
  }
  return {
    ok: true,
    command: 'inspect',
    importId: ctx.importId,
    package: { sha256: ctx.sha, short: ctx.pkg8, format: manifest.format, exporter: manifest.exporter, exportedAt: manifest.createdAt },
    source: manifest.source,
    origin: originText(manifest),
    target: { workspace: ctx.workspace, output: ctx.outRel, ...binding, repoFix: fix },
    already: ctx.journal.state?.status ?? null,
    counts: {
      sessions: plan.sessions.length,
      files: plan.files.length,
      filesNew: plan.files.filter(f => f.status === 'new').length,
      filesSame: plan.files.filter(f => f.status === 'same').length,
      conflicts: plan.files.filter(f => f.status === 'conflict').length,
      repos: plan.repos.length,
      scratch: plan.scratch.length,
      harness: plan.harness.length,
      workItemsOpen: data ? plan.workItems.length : resume.length,
      workItemsReference: plan.closed.length,
      comments: plan.comments.length,
      notes: plan.notes?.length ?? 0,
      memories: plan.memories.length,
      memoriesReference: plan.otherMemories.length,
      conversations: plan.conversations.length,
      capsules: plan.capsules.length,
    },
    recordCounts: manifest.records?.counts ?? null,
    recordsSource: data?.recordsSource ?? null,
    conflicts: conflicts(ctx, plan),
    harness: plan.harness.map(h => ({ item: h.entry.path, target: `~/${h.rel}`, status: h.status })),
    // per repository what apply will do: clone (from `from`), fetch (into an existing clone, or `into`), worktree, reference, skip
    repos: plan.repos.filter(r => safeRel(r.path ?? '')).map(r => {
      const action = repoAction(ctx, manifest, r);
      return { path: r.path, location: r.location ?? null, action, from: action === 'clone' && manifest.version === 2 ? pickRemote(r)?.url ?? null : null, into: r.into ?? null, of: r.of ?? null };
    }),
    credentials: manifest.credentials,
    environment: manifest.environment,
    rebuildable: manifest.rebuildable,
    resume,
    notCarried: notCarried(manifest),
    categories: manifest.categories,
    excluded: manifest.excluded.map(e => ({ path: e.path, reason: e.reason, count: e.count ?? null })),
    notes: [
      '撤销导入时，本次写入的记忆会被永久删除（redact），之后不能恢复。',
      `参考资料（已关闭工单、团队消息、其他项目的记忆、续跑清单）放在 ${ctx.outRel}/，整理完可整个删除；pf doctor 会把 v02-import/ 列为布局外条目。`,
      '旧会话里写的绝对路径（例如 /workspace/...）不会改，只改会话的工作目录。',
      ...(manifest.source.mode === 'external' && !manifest.externalWorkItems?.hubQueried ? ['导出时没能查团队 AIHub：续跑候选里有一部分是在这里查到的你名下暂停/阻塞、仍被旧机器占着的工单，请和用户逐张确认是不是旧机器上的。'] : []),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// host session interface (MIG-VSESS §2): node:http to the token's loopback url, Host and Bearer from the token file

function readToken(ctx) {
  let doc;
  try { doc = JSON.parse(readFileSync(ctx.tokenFile, 'utf8')); } catch { throw new Refusal('token', '读不到本次导入的令牌（请重新上传这个包，主机会重新发令牌）'); }
  if (typeof doc?.token !== 'string' || typeof doc.url !== 'string' || typeof doc.host !== 'string') throw new Refusal('token', 'the import token file is incomplete');
  return doc;
}

export function hostCall(ctx, method, path, body) {
  const token = readToken(ctx);
  const url = new URL(token.url);
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolvePromise, reject) => {
    const req = request({ hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port, method, path: `/api/import-v02/${ctx.importId}${path}`,
      headers: { host: token.host, authorization: `Bearer ${token.token}`, ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}) } },
    res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolvePromise({ status: res.statusCode, body: tryJson(Buffer.concat(chunks).toString('utf8')) ?? {} }));
      res.on('error', reject);
    });
    req.on('error', error => reject(new Refusal('host-unreachable', `the host's import interface is unreachable (${error.code ?? error.message})`)));
    req.end(payload);
  });
}

/** The workspace directory a v0.2 cwd maps to (MIG-VSESS §2.1): <ws>/<rel> when it exists, else none (= workspace). */
function mapCwd(ctx, cwd) {
  const root = ctx.pkg.manifest.source.workspace;
  if (typeof cwd !== 'string' || !(cwd === root || cwd.startsWith(`${root}/`))) return undefined;
  const rest = cwd.slice(root.length).replace(/^\/+/, '');
  if (!rest) return ctx.workspace;
  if (!safeRel(rest)) return undefined;
  const target = join(ctx.workspace, rest);
  try { return realpathSync(target) === target && statSync(target).isDirectory() ? target : undefined; } catch { return undefined; }
}

/** The session's name: Pi Web's index (v0.2) or the station's meta.json (v0.3, `station.title`). */
function sessionTitle(session) {
  const raw = typeof session.piWeb?.name === 'string' ? session.piWeb.name : typeof session.station?.title === 'string' ? session.station.title : '';
  const name = raw.trim();
  return name && !/[\r\n]/.test(name) ? name.slice(0, 200) : undefined;
}

async function importSession(ctx, session) {
  const transcript = readFileSync(join(ctx.pkg.dir, session.path), 'utf8');
  const created = Number.isSafeInteger(session.station?.createdAt) ? session.station.createdAt : Date.parse(session.created ?? '');
  const body = { harness: session.kind, sourceKey: session.path, transcript };
  const cwd = mapCwd(ctx, session.cwd);
  if (cwd) body.cwd = cwd;
  const title = sessionTitle(session);
  if (title) body.title = title;
  if (Number.isSafeInteger(created) && created > 0 && created <= Date.now()) body.createdAt = created;
  const answer = await hostCall(ctx, 'POST', '/sessions', body);
  if (answer.status === 200 && answer.body.sessionId) return { sid: answer.body.sessionId, harness: session.kind, created: answer.body.created !== false };
  if (answer.status === 422 || answer.status === 413) throw new Refusal('session-unusable', `${answer.body.code ?? answer.status}: ${answer.body.error ?? ''}`.trim());
  throw new Refusal('host-refused', `the host refused session ${session.path}: ${answer.status} ${answer.body.code ?? ''} ${answer.body.error ?? ''}`.trim());
}

// ---------------------------------------------------------------------------------------------------------------
// bodies and reference documents

function createBody(ctx, plan, wi, idmap, target) {
  const notes = [];
  const newParent = wi.parent_id ? idmap.ids.get(wi.parent_id) : undefined;
  if (wi.parent_id && !newParent) notes.push(`原父工单 ${plan.byId.get(wi.parent_id)?.slug ?? wi.parent_id} 已关闭或不在本次导入范围，已去掉 parent（见 ${ctx.outRel}/work-items/）。`);
  for (const dep of plan.depsByWi.get(wi.id) ?? []) {
    if (dep.kind !== 'blocks') continue;
    const blocker = plan.byId.get(dep.blocking_wi_id);
    const mapped = blocker && idmap.slugs.get(blocker.slug);
    notes.push(mapped
      ? `原依赖：等 ${mapped}（原 ${blocker.slug}）完成；登记工单不能当阻塞方，两张票都绑定 lane 后用 \`pf file dep add ${mapped} <本票>\` 重建（见续跑清单）。`
      : blocker && OPEN.has(blocker.status) && !plan.workItems.includes(blocker)
        ? `原依赖：等 ${blocker.slug}（其他项目，未导入）。`
        : `原依赖：等 ${blocker?.slug ?? dep.blocking_wi_id}（已关闭，已去掉）。`);
  }
  const head = [`> v0.2 导入 [v02:${wi.slug}]：原工单 ${wi.slug}（${wi.id}），原作者 ${plan.who(wi.reporter)}，创建于 ${wi.created_at}，更新于 ${wi.updated_at}，原状态 ${wi.status}，原 lane ${wi.bundle_name ?? '无'}。`,
    ...notes.map(note => `> ${note}`)];
  const content = `${head.join('\n')}\n\n${idmap.rewrite(wi.content ?? '')}`;
  const v02 = { ...(wi.attrs.v02 && typeof wi.attrs.v02 === 'object' ? wi.attrs.v02 : {}), import: ctx.pkg8, id: wi.id, slug: wi.slug, status: wi.status,
    ...(wi.bundle_name ? { lane: wi.bundle_name } : {}) };
  const body = { project: target.project, goal: wi.goal, content, priority: wi.priority, labels: wi.labels, attrs: { ...wi.attrs, v02 } };
  if (wi.milestone) body.milestone = wi.milestone;
  if (newParent) body.parent_id = newParent;
  // the inventory is frozen at create and must hold every repo the capsule recorded (else DAEMON-507 at claim, for
  // good): one the target project cannot cover yet is left off — the claim then clones every project repo, so adding
  // the missing repos to the project later is enough
  if (wi.repos.length) {
    const wanted = [...new Set([...wi.repos, ...(ctx.capsuleRepos?.get(wi.id) ?? [])])];
    const lacking = ctx.targetRepos ? wanted.filter(name => !ctx.targetRepos.has(name)) : wanted;
    if (!lacking.length) body.repo_inventory = wanted.map(name => ({ name }));
    else body.content = body.content.replace('\n\n', `\n> 原仓库清单 ${wi.repos.join('、')} 里 ${lacking.join('、')} 不在目标项目，未设仓库清单（领取时克隆项目的全部仓库）。\n\n`);
  }
  return body;
}

function findImportedWi(ctx, wi, target) {
  const found = ctx.pf(['queue', '--project', target.project, '--attr', `v02.import=${ctx.pkg8}`, '--attr', `v02.id=${wi.id}`, '--summary'], { profile: target.profile });
  const item = found.exit === 0 ? (found.json?.items ?? []).find(row => row.status !== 'canceled') : undefined;
  return item ? { newId: item.id, newSlug: item.slug } : undefined;
}

const commentBody = (plan, comment, idmap, note) =>
  `> v0.2 导入 [v02:${comment.id}]：原作者 ${plan.who(comment.author)}，原时间 ${comment.created_at}${note ? `，${note}` : ''}。\n\n${idmap.rewrite(comment.body)}`;

function memoryContent(plan, memory, idmap, notes) {
  const head = [`> v0.2 导入 [v02:${memory.id}]：原作者 ${plan.who(memory.owner_user_id)}，创建于 ${memory.created_at}，更新于 ${memory.updated_at}。`, ...notes.map(n => `> ${n}`)];
  return `${head.join('\n')}\n\n${idmap.rewrite(memoryBody(memory.content))}`;
}

const cell = value => String(value ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

const NOTE_KINDS = { decision: '自行决定', question: '待确认', notice: '注意点', out_of_scope: '范围外', risk: '风险' };
const NOTE_STATES = { open: '未整理', handled: '已处理', pending: '待确认', follow_up: '尾巴', dropped: '不处理', agreed: '已同意',
  disagreed: '已不同意', deferred: '已延后' };
const NOT_IN_TAB = '导入的运行记录不会写进这台主机 AIHub 的运行记录；要处理的请在这里按评论处理。';

/** A fenced block for TEXT: a fence longer than any backtick run inside it. */
function fenced(text) {
  const longest = Math.max(0, ...[...String(text).matchAll(/`+/g)].map(m => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [`${fence}text`, text, fence];
}

/**
 * One run note as Markdown: kind, title and state, where and when it was noted, its text and evidence, then the wrap's
 * mark and a person's conclusion. `ref` names a work item (a mapped one by its new slug); `rewrite` maps the old ids in
 * the text (identity for the reference material, which keeps the source's words).
 */
function noteMarkdown(plan, note, ref, rewrite = text => text) {
  const where = [note.step && `步骤 ${note.step}`, note.round > 0 && `第 ${note.round} 轮`, `记录于 ${note.noted_at}`].filter(Boolean).join('，');
  const out = [`### ${NOTE_KINDS[note.kind] ?? note.kind}：${note.title}（${NOTE_STATES[note.state] ?? note.state}）`, '', `${where}。`, ''];
  if (note.body) out.push(rewrite(note.body), '');
  if (note.evidence) out.push('证据：', '', ...fenced(note.evidence), '');
  const outcome = [note.mark_reason && `收尾理由：${note.mark_reason}`,
    note.resolution_reason && `结论：${note.resolution_reason}${note.resolved_by ? `（${plan.who(note.resolved_by)}${note.resolved_at ? `，${note.resolved_at}` : ''}）` : ''}`,
    note.followup_wi_id && `后续工单 ${ref(note.followup_wi_id)}`, note.defer_milestone && `延后到里程碑 ${note.defer_milestone}`,
    note.defer_wi_id && `延后到工单 ${ref(note.defer_wi_id)}`].filter(Boolean);
  if (outcome.length) out.push(rewrite(outcome.join('；')), '');
  return out;
}

/**
 * The comment that carries an imported work item's run notes: the notes cannot be written back as notes (only the
 * machine running a step may add one), so they travel as one comment, marked for a retry to find. Past MAX_MEMORY it
 * lists the titles and points at the reference material.
 */
function notesComment(ctx, plan, wi, notes, idmap) {
  const ref = id => { const old = plan.byId.get(id); return idmap.slugs.get(old?.slug) ?? old?.slug ?? id; };
  const head = [`> v0.2 导入 [v02-notes:${wi.id}]：原工单 ${wi.slug} 的运行记录 ${notes.length} 条，原样抄录。${NOT_IN_TAB}`, ''];
  const full = [...head, ...notes.flatMap(n => noteMarkdown(plan, n, ref, text => idmap.rewrite(text)))].join('\n');
  if (Buffer.byteLength(full) <= MAX_MEMORY) return full;
  return [...head, `全文太长，见 ${ctx.outRel}/work-items/${slugSafe(wi.slug)}.md。`, '',
    ...notes.map(n => `- ${NOTE_KINDS[n.kind] ?? n.kind}：${n.title}（${NOTE_STATES[n.state] ?? n.state}）`)].join('\n');
}

function referenceWi(ctx, plan, wi, idmap) {
  const comments = plan.commentsByWi.get(wi.id) ?? [];
  const events = plan.eventsByWi.get(wi.id) ?? [];
  const notes = plan.notesByWi.get(wi.id) ?? [];
  const deps = plan.depsByWi.get(wi.id) ?? [];
  const now = idmap.slugs.get(wi.slug);
  const parent = wi.parent_id ? plan.byId.get(wi.parent_id)?.slug ?? wi.parent_id : null;
  const out = [
    `# ${wi.slug} — ${wi.goal}`, '',
    `> v0.2 导入的参考资料（只读）。${now ? `未完成工单已导入为 ${now}。` : ''}`, '',
    '| 字段 | 值 |', '|---|---|',
    `| id | ${wi.id} |`, `| 状态 | ${wi.status} |`, `| 优先级 | ${wi.priority} |`, `| lane | ${cell(wi.bundle_name)} |`,
    `| 父工单 | ${cell(parent)} |`, `| 原作者 | ${cell(plan.who(wi.reporter))} |`, `| 处理人 | ${cell(wi.assignee ? plan.who(wi.assignee) : null)} |`, `| 里程碑 | ${cell(wi.milestone)} |`,
    `| 最后步骤 | ${cell(wi.step)} |`, `| 等待 | ${cell(wi.waiting_on)} |`,
    `| 标签 | ${cell(wi.labels.join(', ') || null)} |`, `| 创建 | ${wi.created_at} |`, `| 更新 | ${wi.updated_at} |`, `| 关闭 | ${cell(wi.closed_at)} |`,
    `| attrs | \`${cell(JSON.stringify(wi.attrs))}\` |`,
    '', '## 正文', '', wi.content || '（无）', '',
  ];
  if (deps.length) {
    out.push('## 依赖', '');
    for (const dep of deps) out.push(`- ${dep.kind}：${plan.byId.get(dep.blocking_wi_id)?.slug ?? dep.blocking_wi_id}`);
    out.push('');
  }
  if (comments.length) {
    out.push('## 评论', '');
    for (const c of comments) out.push(`### ${c.id} — ${plan.who(c.author)}，${c.created_at}${c.reply_to ? `（回复 ${c.reply_to}）` : ''}`, '', c.body, '');
  }
  if (notes.length) {
    out.push('## 运行记录', '', `> ${NOT_IN_TAB}`, '');
    for (const n of notes) out.push(...noteMarkdown(plan, n, id => plan.byId.get(id)?.slug ?? id));
  }
  if (events.length) {
    out.push('## 历史', '', '| 时间 | 操作者 | 事件 | 内容 |', '|---|---|---|---|');
    for (const e of events) out.push(`| ${e.created_at} | ${cell(e.actor ? plan.who(e.actor) : null)} | ${cell(e.event_type)} | \`${cell(e.payload)}\` |`);
    out.push('');
  }
  return out.join('\n');
}

function referenceConversation(plan, conv) {
  const title = conv.name ? `# 团队消息：${conv.name}（${conv.id}）` : `# 团队消息 ${conv.id}`;
  const out = [title, '', `> v0.2 导入的参考资料（只读）。成员：${conv.members.map(plan.who).join('、') || '—'}；创建于 ${conv.created_at}。`, ''];
  for (const m of conv.messages) {
    out.push(`### ${plan.who(m.sender_id)}，${m.created_at}${m.about_wi ? `（关于 ${m.about_wi}）` : ''}${m.reply_to ? `（回复 ${m.reply_to}）` : ''}`, '', m.text, '');
  }
  return out.join('\n');
}

function referenceMemory(plan, m) {
  return [`# ${m.title ?? m.id}`, '',
    `> v0.2 导入的参考资料（只读）：项目 ${plan.projectName.get(m.project_id) ?? m.project_id} 的记忆 ${m.id}，类型 ${m.type}，原作者 ${plan.who(m.owner_user_id)}，创建于 ${m.created_at}。`,
    '', memoryBody(m.content)].join('\n');
}

function writeOut(ctx, rel, text) {
  const path = join(ctx.out, rel);
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  writeFileSync(path, text.endsWith('\n') ? text : `${text}\n`, { mode: 0o644 });
}

function copyOut(ctx, src, rel) {
  const path = join(ctx.out, rel);
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  copyFileSync(src, path);
}

function resumeMd(ctx, rows, deps, profile, fix, report = null, machine = null) {
  const pfp = profile ? `pf --profile ${profile}` : 'pf';
  const importRel = relative(ctx.workspace, ctx.importPath);
  const out = ['# 续跑清单（v0.2 导入）', '', `包 ${ctx.pkg8}。按顺序逐张处理；每张执行前先和用户确认。\`<导入脚本>\` 是 import-v02 skill 里的 import-v02.mjs。`, ''];
  if (!rows.length) out.push('没有需要续跑的工单。', '');
  if (fix) {
    out.push('## 先补仓库', '', `目标项目缺少 capsule 需要的仓库：${fix.missing.map(r => r.name).join('、')}。缺仓库时领取会报 DAEMON-507、工单进 blocked，所以这些工单先保持登记工单。`,
      '补仓库要项目维护者或管理员；这条命令会整体替换项目的仓库清单（已含现有仓库）：', '', '```', fix.command, '```', '');
    if (fix.missing.some(r => !r.url)) out.push('- `<url>` 处包里没有地址，请用户提供。', '');
  }
  for (const row of rows) {
    const name = row.newSlug ? `${row.newSlug}（原 ${row.slug}）` : row.slug;
    out.push(`## ${name} — ${row.goal ?? ''}`, '');
    if (row.mode === 'adopt') {
      const command = `node <导入脚本> resume ${importRel} ${row.newSlug}`;
      if (row.resumable === true || row.resumable === null) {
        out.push(`- lane \`${row.lane ?? '未知'}\`，从步骤 \`${row.step || '第 1 步'}\` 接着做${row.done?.length ? `（已完成：${row.done.join('、')}）` : ''}。`, '- 续跑（脚本执行 `pf submit --adopt-capsule` 并解读结果）：', '', '```', command, '```', '',
          '- 成功后 capsule 已进 AIHub，`chain.bundle` 可以删。', '');
      } else if (row.bundle && row.missingRepos?.length) {
        out.push(`- 现在不能续跑：${row.reason}。先执行上面「先补仓库」的命令，然后：`, '', '```', command, '```', '');
      } else if (row.bundle) {
        out.push(`- 现在不能续跑：${row.reason}。修好后可执行：`, '', '```', command, '```', '');
      } else {
        out.push(`- 不能续跑：${row.reason}。`, `- 已建为登记工单${row.newSlug ? ` ${row.newSlug}` : ''}；原工单的完整记录见 \`${ctx.outRel}/work-items/${slugSafe(row.slug)}.md\`。`, '');
      }
    } else {
      out.push(`- 工单仍在团队 AIHub 上（id 不变），lane \`${row.lane ?? '未知'}\`。先确认它是 v0.2 工作站上暂停的那张。`, '- 续跑：', '', '```',
        `${pfp} ops end-session ${row.id} --reason "v0.2→v0.3 迁移"`, `${pfp} machines primary ${machine ?? '<本机 machine id>'}`, `${pfp} submit ${row.id}`, '```', '',
        '- `pf ops end-session` 需要 AIHub 管理员或项目维护者；没有权限时请维护者执行这一步。',
        '- `pf machines primary` 把这台主机设为你的主主机：工单只在执行人的主主机上领取，从 v0.2 迁来的人主主机通常还是先注册的 v0.2 工作站，不先设，`pf submit` 会被拒（waits for the primary host）。设一次就够；之后你执行的工单只在这台主机上领，旧主机不再领。',
        ...(machine ? [] : [`- \`<本机 machine id>\` 换成这台主机的 id：\`${pfp} ops status\` 第一行 \`daemon:\` 后面的第一个词。`]),
        `- v0.2 停机前没有 pause 的，领取可能报 DAEMON-518：只能 \`pf answer ${row.id} --text "迁移后继续" --accept-lost-work\`（丢掉最后一次推送后的进度）或 \`pf cancel ${row.id}\`。`,
        '- 团队 AIHub 上先和团队确认没有别的机器会领走它。', '');
    }
  }
  if (deps.length) {
    out.push('## 依赖（两张票都绑定 lane 之后再建）', '');
    for (const d of deps) out.push(`- \`${pfp} file dep add ${d.blocker} ${d.blocked}\``);
    out.push('');
  }
  if (report?.repos.failed.length) {
    const row = r => `- \`${r.path}\`：${r.reason}${r.bundle ? `。未推送的提交在 \`${r.bundle}\`` : ''}`;
    const retry = report.repos.failed.filter(r => r.retry);
    const manual = report.repos.failed.filter(r => !r.retry);
    out.push('## 没导入成功的仓库', '');
    if (retry.length) {
      out.push('### 重试有用（网络、凭据或远端暂时不可达）', '', `原因修好后（例如在这台主机登录了需要的凭据），对导入对话再运行一次 \`node <导入脚本> apply ${importRel}\`：只重试这些仓库。以最近一次 apply 的回答为准。`, '');
      for (const r of retry) out.push(row(r));
      out.push('');
    }
    if (manual.length) {
      out.push('### 重试没用（缺依赖的提交，或包里的 bundle 用不上）：手工取回', '',
        '未推送的提交在下面写的 bundle 文件里。手工取回：`git clone <远端> <目录>`，缺的依赖提交还在别处（例如旧机器）时先取进这个目录，再在里面 `git fetch <bundle 文件> \'refs/heads/*:refs/heads/v02/*\'`。', '');
      for (const r of manual) out.push(row(r));
      out.push('');
    }
  }
  if (report) {
    out.push('## 重建环境', '', '导入只带数据，开发环境要在这台主机上按各仓库的环境声明重建：在工作空间菜单打开「⋯ → 重建环境」，看清单、勾选后执行。'
      + (report.environment?.snapshot ? `旧主机装了什么记在 \`${report.environment.snapshot}\`，重建页会在各项旁边显示「旧主机：<版本>」。` : ''), '');
  }
  if (report?.credentials.length) {
    out.push('## 要重新登录的凭据', '', '凭据和私钥不进数据包，只带了名字和用途；请在这台主机上重新登录或另行搬运：', '');
    for (const c of report.credentials) out.push(`- \`${c.name}\`：${c.purpose}${c.source === 'declared' ? '（仓库的环境声明要求）' : ''}`);
    out.push('');
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// .repo (MIG-EXP §2: repos/<path>/{repo.bundle,worktree.diff,untracked/…})

function git(args, opts = {}) {
  const run = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', ...opts });
  if (run.status !== 0) throw new Refusal('git-failed', `git ${args.find(a => !a.startsWith('-') && a !== args[1]) ?? args[0]}: ${(run.stderr || run.error?.message || '').trim().split('\n').at(-1)}`);
  return run.stdout;
}

const gitOk = args => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).status === 0;
const refsDigest = dest => sha256(git(['-C', dest, 'for-each-ref', '--format=%(objectname) %(refname)']));
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const REMOTE_NAME = /^[A-Za-z0-9._-]+$/;
const pickRemote = repo => { const remotes = (repo.remotes ?? []).filter(r => typeof r?.url === 'string' && r.url); return remotes.find(r => r.name === 'origin') ?? remotes[0] ?? null; };

/**
 * git against a remote (clone, fetch): never prompts; a failure is a `repo-unavailable` refusal saying why in words —
 * missing credentials (log in on this host, then run apply again) or the remote's own answer.
 */
function netGit(args) {
  const run = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (run.status === 0) return run.stdout;
  const text = `${run.stderr ?? ''}${run.error?.message ?? ''}`.trim();
  const last = text.split('\n').at(-1) ?? '';
  throw new Refusal('repo-unavailable', /denied|authenticat|could not read username|permission|host key|publickey|\b40[13]\b/i.test(text)
    ? `缺凭据，登录后重试（${last}）` : `克隆失败：${last}`);
}

/** The refs/heads/ prefix a capsule or scratch repository's branches land under in its .repo clone: v02/<old path>/. */
function v02Prefix(path) {
  const parts = path.split('/').map(part => part.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\./, '_').replace(/\.lock$/, '_lock').replace(/\.\.+/g, '_'));
  return `v02/${parts.join('/')}/`;
}

/**
 * What the import does with one repository: clone (a missing .repo/<name>), fetch (into an existing .repo/<name>, or a
 * capsule/scratch repository's commits into its `into`), worktree (a capsule/scratch worktree: its branch came with its
 * repository), reference (a bundle kept in v02-import/<pkg8>/ only) or skip.
 */
function repoAction(ctx, manifest, repo) {
  const bundle = !!repo.bundle && manifest.entries.has(repo.bundle);
  if (manifest.version === 1) return !bundle ? 'skip' : repo.location !== 'repo-dir' ? 'reference' : lstatOrNull(join(ctx.workspace, repo.path)) ? 'fetch' : 'clone';
  if (repo.reason === 'empty') return 'skip';
  if (repo.location === 'capsule' || repo.location === 'scratch') {
    return repo.reason === 'worktree' ? 'worktree' : !bundle ? 'skip' : repo.into && safeRel(repo.into) ? 'fetch' : 'reference';
  }
  if (repo.location !== 'repo-dir') return bundle ? 'reference' : 'skip';
  if (lstatOrNull(join(ctx.workspace, repo.path))) return bundle ? 'fetch' : 'skip';
  return pickRemote(repo) || (bundle && repo.bundleScope === 'all') ? 'clone' : 'skip';
}

/** Puts a fresh clone's untracked files back (nothing there to collide with). */
function placeUntracked(ctx, repo, dest) {
  const prefix = `repos/${repo.path}/untracked/`;
  for (const path of (repo.untracked ?? []).filter(p => ctx.pkg.manifest.entries.has(p))) {
    const rel = path.slice(prefix.length);
    if (!path.startsWith(prefix) || !safeRel(rel) || rel.split('/')[0] === '.git') continue;
    const kind = targetState(dest, rel).kind;
    if (kind === 'missing' || kind === 'missing-parent') placeFile(join(ctx.pkg.dir, path), dest, rel);
  }
}

/** A ref's commit in DEST, or null. */
const refOid = (dest, ref) => spawnSync('git', ['-C', dest, 'rev-parse', '-q', '--verify', `${ref}^{commit}`], { encoding: 'utf8' }).stdout?.trim() || null;
const isAncestor = (dest, a, b) => gitOk(['-C', dest, 'merge-base', '--is-ancestor', a, b]);
/** Deletes every ref under PREFIX in DEST (a temporary namespace). */
function dropRefs(dest, prefix) {
  for (const ref of git(['-C', dest, 'for-each-ref', '--format=%(refname)', prefix]).split('\n').filter(Boolean)) gitOk(['-C', dest, 'update-ref', '-d', ref]);
}

/** The bundle's prerequisite commits DEST does not have. */
const lackingIn = (dest, repo) => (repo.prerequisites ?? []).filter(oid => OID.test(oid) && !gitOk(['-C', dest, 'cat-file', '-e', `${oid}^{commit}`]));

/**
 * Why a bundle cannot apply: its prerequisites are missing. Retryable (`repo-unavailable`) when a recorded remote could
 * not be reached (network, credentials, a remote away); not (`repo-prerequisites`) when every remote answered and none
 * has them (a branch deleted or force-pushed on the remote after the old machine last fetched).
 */
function lackingRefusal(repo, lacking, unreachable) {
  const what = `缺少 ${repo.path} 的未推送提交所依赖的 ${lacking.length} 个提交（${lacking[0].slice(0, 12)}${lacking.length > 1 ? ' 等' : ''}）`;
  return unreachable.length
    ? new Refusal('repo-unavailable', `${what}：远端 ${unreachable.join('、')} 取不到，网络或凭据修好后再运行一次 apply`)
    : new Refusal('repo-prerequisites', `${what}：记录的远端都没有它们（远端分支可能在导出前被删除或强推过），重试没用`);
}

/**
 * A v2 .repo/<name> that is missing: cloned from its recorded remote (or, without one, from its whole-history bundle);
 * the other recorded remotes added and fetched (the bundle's prerequisites may be on any of them); the bundle fetched
 * into a temporary namespace; each recorded branch placed — created when the clone lacks it, left when the clone's
 * already contains its commit (`behind`: the remote moved on, the clone stays on its newer commit), fast-forwarded when
 * the commit is ahead of it, and when the two diverged (the remote
 * moved on after the export) the clone's kept and the old machine's put at refs/heads/v02/<path>/<branch> (`diverged`);
 * the bundle's tags likewise (refs/tags/v02/<path>/<tag> when the name is taken); HEAD checked out where it was;
 * upstreams restored; untracked files placed. A branch whose commit neither the remotes nor the bundle have is named in
 * `missing`. Anything failing removes the clone again (it did not exist before).
 */
function cloneRepoV2(ctx, repo, dest) {
  const bundle = repo.bundle && ctx.pkg.manifest.entries.has(repo.bundle) ? join(ctx.pkg.dir, repo.bundle) : null;
  const remote = pickRemote(repo);
  const prefix = v02Prefix(repo.path);
  const tmp = 'refs/v02-bundle/';
  mkdirSync(dirname(dest), { recursive: true });
  try {
    if (remote) netGit(['clone', '--quiet', '--no-checkout', '--origin', REMOTE_NAME.test(remote.name) ? remote.name : 'origin', remote.url, dest]);
    else {
      git(['clone', '--quiet', '--no-checkout', bundle, dest]);
      git(['-C', dest, 'remote', 'remove', 'origin']);
    }
    const unreachable = [];
    for (const r of repo.remotes ?? []) {
      if (r === remote || !REMOTE_NAME.test(r?.name ?? '') || typeof r.url !== 'string' || !r.url || gitOk(['-C', dest, 'remote', 'get-url', r.name])) continue;
      git(['-C', dest, 'remote', 'add', r.name, r.url]);
      try { netGit(['-C', dest, 'fetch', '--quiet', r.name]); } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        unreachable.push(r.name);
      }
    }
    if (bundle && remote) {
      const lacking = lackingIn(dest, repo);
      if (lacking.length) throw lackingRefusal(repo, lacking, unreachable);
      const head = (repo.refs ?? []).some(r => r?.name === 'HEAD');
      git(['-C', dest, 'fetch', '--quiet', '--no-tags', bundle, `refs/heads/*:${tmp}heads/*`, `refs/tags/*:${tmp}tags/*`, ...(head ? [`HEAD:${tmp}HEAD`] : [])]);
    }
    const missing = [];
    const diverged = [];
    const behind = [];
    for (const b of repo.branches ?? []) {
      if (!OID.test(b?.commit ?? '') || !gitOk(['check-ref-format', '--branch', String(b.name)])) continue;
      if (!gitOk(['-C', dest, 'cat-file', '-e', `${b.commit}^{commit}`])) { missing.push(b.name); continue; }
      const ref = `refs/heads/${b.name}`;
      const current = refOid(dest, ref);
      if (!current) git(['-C', dest, 'update-ref', ref, b.commit, '']);
      else if (current === b.commit) continue;
      else if (isAncestor(dest, b.commit, current)) behind.push({ name: b.name, remote: current, old: b.commit });
      else if (isAncestor(dest, current, b.commit)) git(['-C', dest, 'update-ref', ref, b.commit, current]);
      else {
        git(['-C', dest, 'update-ref', `refs/heads/${prefix}${b.name}`, b.commit, '']);
        diverged.push(`refs/heads/${prefix}${b.name}`);
      }
    }
    for (const line of git(['-C', dest, 'for-each-ref', '--format=%(objectname) %(refname)', `${tmp}tags/`]).split('\n').filter(Boolean)) {
      const [oid, ref] = line.split(' ');
      const name = ref.slice(`${tmp}tags/`.length);
      const current = spawnSync('git', ['-C', dest, 'rev-parse', '-q', '--verify', `refs/tags/${name}`], { encoding: 'utf8' }).stdout?.trim() || null;
      if (!current) git(['-C', dest, 'update-ref', `refs/tags/${name}`, oid, '']);
      else if (current !== oid) { git(['-C', dest, 'update-ref', `refs/tags/${prefix}${name}`, oid, '']); diverged.push(`refs/tags/${prefix}${name}`); }
    }
    const onBranch = (repo.branches ?? []).some(b => b.name === repo.head && !missing.includes(b.name) && OID.test(b.commit ?? ''));
    if (onBranch) git(['-C', dest, 'checkout', '--quiet', '--force', repo.head]);
    else if (OID.test(repo.commit ?? '') && gitOk(['-C', dest, 'cat-file', '-e', `${repo.commit}^{commit}`])) git(['-C', dest, 'checkout', '--quiet', '--force', '--detach', repo.commit]);
    else gitOk(['-C', dest, 'reset', '--quiet', '--hard']);
    dropRefs(dest, tmp);
    for (const b of repo.branches ?? []) if (b.upstream && !missing.includes(b.name)) gitOk(['-C', dest, 'branch', '--quiet', `--set-upstream-to=${b.upstream}`, b.name]);
    placeUntracked(ctx, repo, dest);
    return { target: relative(ctx.workspace, dest), mode: 'clone', refs: refsDigest(dest), status: statusDigest(dest),
      ...(missing.length ? { missing } : {}), ...(diverged.length ? { diverged } : {}), ...(behind.length ? { behind } : {}) };
  } catch (error) {
    rmSync(dest, { recursive: true, force: true });
    throw error;
  }
}

/**
 * A v2 bundle fetched into an existing clone DEST under refs/heads/<prefix>* and refs/tags/<prefix>* (a detached HEAD as
 * refs/heads/<prefix>detached). When DEST lacks the bundle's prerequisites, every recorded remote is fetched first (by
 * URL, into a temporary namespace dropped afterwards: DEST's own remotes and config are untouched).
 */
function fetchRepoV2(ctx, repo, dest, prefix) {
  const target = relative(ctx.workspace, dest);
  if (!lstatOrNull(join(dest, '.git'))) throw new Refusal('repo-unavailable', `${target} 还没有（它的克隆没成功）：它克隆成功后，再运行一次 apply`);
  const bundle = join(ctx.pkg.dir, repo.bundle);
  const tmp = 'refs/v02-remote/';
  try {
    let lacking = lackingIn(dest, repo);
    const unreachable = [];
    if (lacking.length) {
      for (const [i, r] of (repo.remotes ?? []).entries()) {
        if (typeof r?.url !== 'string' || !r.url) continue;
        try { netGit(['-C', dest, 'fetch', '--quiet', '--no-tags', r.url, `+refs/heads/*:${tmp}${i}/*`]); } catch (error) {
          if (!(error instanceof Refusal)) throw error;
          unreachable.push(REMOTE_NAME.test(r.name ?? '') ? r.name : r.url);
        }
      }
      lacking = lackingIn(dest, repo);
      if (lacking.length) throw lackingRefusal(repo, lacking, unreachable);
    }
    const before = new Set(git(['-C', dest, 'for-each-ref', '--format=%(refname)', `refs/heads/${prefix}`, `refs/tags/${prefix}`]).split('\n').filter(Boolean));
    const head = (repo.refs ?? []).some(r => r?.name === 'HEAD');
    git(['-C', dest, 'fetch', '--quiet', '--no-tags', bundle, `refs/heads/*:refs/heads/${prefix}*`, `refs/tags/*:refs/tags/${prefix}*`, ...(head ? [`HEAD:refs/heads/${prefix}detached`] : [])]);
    const created = git(['-C', dest, 'for-each-ref', '--format=%(objectname) %(refname)', `refs/heads/${prefix}`, `refs/tags/${prefix}`]).split('\n').filter(Boolean)
      .map(line => line.split(' ')).filter(([, ref]) => !before.has(ref)).map(([sha, ref]) => ({ ref, sha }));
    if (repo.location === 'repo-dir') for (const path of (repo.untracked ?? []).filter(p => ctx.pkg.manifest.entries.has(p))) copyOut(ctx, join(ctx.pkg.dir, path), path);
    return { target, mode: 'fetch', created };
  } finally {
    dropRefs(dest, tmp);
  }
}
const statusDigest = dest => sha256(git(['-C', dest, 'status', '--porcelain', '--untracked-files=all']));

/** A v1 repository: cloned from its whole-history bundle, or its branches fetched to refs/heads/v02/* when it exists. */
function importRepoV1(ctx, repo, dest) {
  const bundle = join(ctx.pkg.dir, repo.bundle);
  const untracked = (repo.untracked ?? []).filter(path => ctx.pkg.manifest.entries.has(path));
  if (!lstatOrNull(dest)) {
    mkdirSync(dirname(dest), { recursive: true });
    git(['clone', '--quiet', bundle, dest]);
    git(['-C', dest, 'remote', 'remove', 'origin']);
    for (const remote of repo.remotes ?? []) {
      if (/^[A-Za-z0-9._-]+$/.test(remote?.name ?? '') && typeof remote.url === 'string') git(['-C', dest, 'remote', 'add', remote.name, remote.url]);
    }
    // untracked files go back into a fresh clone (nothing there to collide with)
    const prefix = `repos/${repo.path}/untracked/`;
    for (const path of untracked) {
      const rel = path.slice(prefix.length);
      if (!path.startsWith(prefix) || !safeRel(rel) || rel.split('/')[0] === '.git') continue;
      const kind = targetState(dest, rel).kind;
      if (kind === 'missing' || kind === 'missing-parent') placeFile(join(ctx.pkg.dir, path), dest, rel);
    }
    return { target: relative(ctx.workspace, dest), mode: 'clone', refs: refsDigest(dest), status: statusDigest(dest) };
  }
  const before = new Set(git(['-C', dest, 'for-each-ref', '--format=%(refname)', 'refs/heads/v02/']).split('\n').filter(Boolean));
  git(['-C', dest, 'fetch', '--quiet', bundle, 'refs/heads/*:refs/heads/v02/*']);
  const created = git(['-C', dest, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/v02/']).split('\n').filter(Boolean)
    .map(line => line.split(' ')).filter(([, ref]) => !before.has(ref)).map(([sha, ref]) => ({ ref, sha }));
  for (const path of untracked) copyOut(ctx, join(ctx.pkg.dir, path), path);
  return { target: relative(ctx.workspace, dest), mode: 'fetch', created };
}

/**
 * The repositories, .repo/<name> ones first (a capsule or scratch repository's commits go into one of them). v1: a
 * missing repo cloned from its bundle, an existing one's branches fetched to refs/heads/v02/*. v2: see repoAction; a
 * clone or fetch that fails is journaled `failed` and named in report.repos.failed (ONLY: the journal keys to retry).
 * Diffs stay files in v02-import/<pkg8>/.
 */
async function importRepos(ctx, pkg, plan, report, only = null) {
  const journal = ctx.journal;
  const manifest = pkg.manifest;
  const ordered = plan.repos.filter(repo => safeRel(repo.path ?? '')).map((repo, i) => [repo, i])
    .sort(([a, i], [b, j]) => (a.location === 'repo-dir' ? 0 : 1) - (b.location === 'repo-dir' ? 0 : 1) || i - j).map(([repo]) => repo);
  for (const repo of ordered) {
    const key = `repo:${repo.path}`;
    if (only && !only.has(key)) continue;
    if (repo.diff && manifest.entries.has(repo.diff)) copyOut(ctx, join(pkg.dir, repo.diff), repo.diff);
    const action = repoAction(ctx, manifest, repo);
    if (action === 'skip') {
      if (manifest.version === 1 && repo.reason === 'all-pushed-clean' && !lstatOrNull(join(ctx.workspace, repo.path)) && repo.remotes?.[0]?.url) {
        report.repos.notes.push(`${repo.path} 在 v0.2 已全部推送，包里没带：需要时从 ${repo.remotes[0].url} 重新 clone。`);
      }
      continue;
    }
    if (action === 'worktree') {
      // v2: `of` is the repository whose one bundle carries this worktree's branch (it lands where that one's commits do)
      const owner = repo.of ? plan.repos.find(r => r.path === repo.of) : null;
      const where = !owner ? null : owner.location === 'repo-dir' ? `${owner.path} 的分支 ${repo.head}`
        : owner.into ? `${owner.into} 的 refs/heads/${v02Prefix(owner.path)}${repo.head}` : `${ctx.outRel}/${owner.bundle ?? `repos/${owner.path}/repo.bundle`}`;
      report.repos.notes.push(owner ? `${repo.path} 是 ${owner.path} 的 worktree：它检出的分支 ${repo.head} 随 ${owner.path} 的提交导入（在 ${where}），没有重建 worktree。`
        : repo.into ? `${repo.path} 是 ${repo.into} 的 worktree：分支 ${repo.head} 随 ${repo.into} 一起导入，没有重建 worktree。`
          : `${repo.path} 是一个 worktree：它的分支 ${repo.head} 在它所属仓库的提交里。`);
      continue;
    }
    if (action === 'reference') {
      // a nested repo's worktree came in through files/; its history stays a reference bundle
      copyOut(ctx, join(pkg.dir, repo.bundle), repo.bundle);
      for (const path of repo.untracked ?? []) if (manifest.entries.has(path)) copyOut(ctx, join(pkg.dir, path), path);
      report.repos.reference++;
      const remote = pickRemote(repo);
      report.repos.notes.push(manifest.version === 2 && repo.bundleScope === 'unpushed'
        ? `${repo.path} 的未推送提交放在 ${ctx.outRel}/${repo.bundle}：先 git clone ${remote?.url ?? '它的远端'}，再在里面 git fetch 这个 bundle。`
        : `${repo.path} 的提交历史放在 ${ctx.outRel}/${repo.bundle}（可 git clone 它找回未推送的提交）。`);
      continue;
    }
    const nested = action === 'fetch' && repo.location !== 'repo-dir';
    const dest = join(ctx.workspace, nested ? repo.into : repo.path);
    const prefix = nested ? v02Prefix(repo.path) : 'v02/';
    let done;
    try {
      done = await journal.act('repo', key, () => (manifest.version === 1 ? importRepoV1(ctx, repo, dest)
        : action === 'clone' ? cloneRepoV2(ctx, repo, dest) : fetchRepoV2(ctx, repo, dest, prefix)));
    } catch (error) {
      if (manifest.version === 1 || !(error instanceof Refusal) || !['repo-unavailable', 'repo-prerequisites', 'git-failed'].includes(error.code)) throw error;
      // a retry helps only when a remote was out of reach; the unpushed commits stay at hand either way
      const retry = error.code === 'repo-unavailable';
      const bundle = repo.bundle && manifest.entries.has(repo.bundle) ? (copyOut(ctx, join(pkg.dir, repo.bundle), repo.bundle), `${ctx.outRel}/${repo.bundle}`) : null;
      const reason = error.code === 'git-failed' ? `导入失败，重试没用：${error.message}` : error.message;
      journal.record(key, { kind: 'repo', state: 'failed', reason, retry });
      report.repos.failed.push({ path: repo.path, reason, retry, bundle });
      continue;
    }
    if (done.mode === 'clone') {
      report.repos.cloned++;
      if (done.missing?.length) report.repos.notes.push(`${repo.path} 的分支 ${done.missing.join('、')} 的提交远端和包里都没有，没有建出来。`);
      for (const b of done.behind ?? []) {
        report.repos.notes.push(`${repo.path} 的分支 ${b.name} 停在远端更新的 ${b.remote.slice(0, 12)}，旧主机在 ${b.old.slice(0, 12)}（远端在导出后前进了）`
          + `${b.name === repo.head && repo.diff ? `；${ctx.outRel}/${repo.diff} 是按旧主机的 HEAD 做的，对照时以 ${b.old.slice(0, 12)} 为准` : ''}。`);
      }
      if (done.diverged?.length) report.repos.notes.push(`${repo.path}：远端在导出后前进了，和旧主机的版本分叉；克隆保留远端的版本，旧主机的版本在 ${done.diverged.join('、')}，未自动合并。`);
    } else {
      report.repos.fetched++;
      report.repos.notes.push(nested ? `${repo.path} 的未推送提交取到了 ${repo.into} 的 refs/heads/${prefix}*，没有重建它的目录。`
        : `${repo.path} 已存在：${manifest.version === 1 ? 'v0.2' : '旧主机'}的分支取到了 refs/heads/v02/*，未自动合并。`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// apply

/**
 * Done already: the repositories whose import failed for a reason a retry can fix (a remote out of reach) are retried
 * (v2), nothing else; the saved result is updated (the failures not retried stay listed).
 */
async function retryRepos(ctx) {
  const journal = ctx.journal;
  const failed = [...journal.items.values()].filter(item => item.kind === 'repo' && item.state === 'failed' && item.retry !== false);
  const result = journal.state.result ?? null;
  if (!failed.length) return { ok: true, command: 'apply', already: 'imported', detail: '这个包已经导入过了。', result };
  const { pkg, plan } = await load(ctx);
  const report = { repos: { cloned: 0, fetched: 0, reference: 0, failed: [], notes: [] } };
  await importRepos(ctx, pkg, plan, report, new Set(failed.map(item => item.key)));
  if (result?.report?.repos) {
    const repos = result.report.repos;
    const retried = new Set(failed.map(item => item.key));
    Object.assign(repos, { cloned: repos.cloned + report.repos.cloned, fetched: repos.fetched + report.repos.fetched,
      failed: [...repos.failed.filter(r => !retried.has(`repo:${r.path}`)), ...report.repos.failed],
      notes: [...repos.notes, ...report.repos.notes] });
  }
  journal.saveState({ result });
  rmSync(join(ctx.work, 'pkg'), { recursive: true, force: true });
  return { ok: true, command: 'apply', already: 'imported', detail: '这个包已经导入过了；上次没成功的仓库重试了一遍。',
    retried: { cloned: report.repos.cloned, fetched: report.repos.fetched, failed: report.repos.failed }, notes: report.repos.notes, result };
}

export async function apply(ctx, decisionsPath) {
  const decisions = readDecisions(decisionsPath);
  const journal = ctx.journal;
  if (journal.state?.status === 'done') return retryRepos(ctx);
  if (journal.state?.status === 'undoing') throw new Refusal('undo-unfinished', '上一次撤销没有做完：请先再运行一次 undo。');
  const { pkg, data, plan } = await load(ctx);
  const manifest = pkg.manifest;
  // a resumed apply keeps the target it started with
  const pinned = journal.state?.status === 'applying' && journal.state.target ? journal.state.target : null;
  const binding = chooseTarget(ctx, manifest, pinned ? { target: pinned } : decisions);
  const target = binding.target;
  if (data && !target) throw new Refusal(binding.problems[0]?.code === 'unbound' ? 'binding-required' : 'target-required', binding.problems.map(p => p.detail).join(' '), { candidates: binding.candidates });
  const open = conflicts(ctx, plan);
  const unanswered = open.filter(c => !(c.path in decisions.files) && !decisions.default);
  if (unanswered.length) throw new Refusal('decisions-missing', `${unanswered.length} 个冲突还没有答案`, { conflicts: unanswered.map(c => c.path) });
  for (const c of open) {
    const choice = decisions.files[c.path] ?? decisions.default;
    if (!c.choices.includes(choice)) throw new Refusal('decisions', `${c.path} 不能选 ${choice}（可选：${c.choices.join('、')}）`);
  }
  const me = target ? whoami(ctx, target.profile) : null;
  const now = new Date().toISOString();
  if (journal.state?.status === 'undone') {
    journal.rotate(journal.state.applyN);
    journal.saveState({ status: 'applying', applyN: journal.state.applyN + 1, startedAt: now, result: null, target, whoami: me?.id ?? null });
  } else if (!journal.state) {
    journal.saveState({ version: 1, importId: ctx.importId, workspace: ctx.workspace, out: ctx.outRel, applyN: 1, status: 'applying', startedAt: now, target, whoami: me?.id ?? null });
  } else journal.saveState({ target, whoami: me?.id ?? null });
  const applyN = journal.state.applyN;
  const report = { files: { written: 0, same: 0, kept: 0, v02: 0, overwritten: 0, skipped: [] }, repos: { cloned: 0, fetched: 0, reference: 0, failed: [], notes: [] },
    scratch: 0, harness: { written: 0, same: 0, v02: 0, blocked: [] }, sessions: { imported: 0, existing: 0, unusable: [] }, workItems: 0, comments: 0, noteComments: 0, memories: 0, memoriesTooLarge: [], capsules: 0, references: 0 };

  // 0. the output directory, journaled so undo knows this import made what is in it
  await journal.act('dir', 'dir:out', () => { mkdirSync(ctx.out, { recursive: true, mode: 0o755 }); return { target: ctx.outRel }; });

  // 1. files into the workspace root
  for (const file of plan.files) {
    const key = `file:${file.rel}`;
    const src = join(pkg.dir, file.entry.path);
    const known = journal.items.get(key);
    if (!known && file.status === 'same') { report.files.same++; continue; }
    const choice = known?.kind === 'file-v02' ? 'v02' : known?.kind === 'file-overwrite' ? 'overwrite' : known?.kind === 'file' || file.status === 'new' ? 'new'
      : decisions.files[file.rel] ?? decisions.default;
    if (choice === 'keep') { report.files.kept++; continue; }
    const landed = rel => () => { const t = targetState(ctx.workspace, rel); return t.kind === 'file' && fileSha(t.path) === file.entry.sha256 ? { target: rel, sha: file.entry.sha256 } : undefined; };
    if (choice === 'new') {
      if (known?.state === 'skipped') { report.files.skipped.push(file.rel); continue; }
      try {
        await journal.act('file', key, () => ({ target: file.rel, sha: file.entry.sha256, dirs: placeFile(src, ctx.workspace, file.rel) }), landed(file.rel));
        report.files.written++;
      } catch (error) {
        if (!(error instanceof Refusal) || !['target-appeared', 'target-unsafe'].includes(error.code)) throw error;
        journal.record(key, { kind: 'file', state: 'skipped', reason: error.code });
        report.files.skipped.push(file.rel);
      }
    } else if (choice === 'v02') {
      if (known?.state === 'skipped') { report.files.skipped.push(file.rel); continue; }
      let rel = known?.target ?? `${file.rel}.v02`;
      if (!known && !['missing', 'missing-parent'].includes(targetState(ctx.workspace, rel).kind)) rel = `${file.rel}.v02-${ctx.pkg8}`;
      try {
        await journal.act('file-v02', key, () => ({ target: rel, sha: file.entry.sha256, dirs: placeFile(src, ctx.workspace, rel) }), landed(rel));
        report.files.v02++;
      } catch (error) {
        if (!(error instanceof Refusal) || !['target-appeared', 'target-unsafe'].includes(error.code)) throw error;
        journal.record(key, { kind: 'file-v02', state: 'skipped', reason: error.code });
        report.files.skipped.push(file.rel);
      }
    } else if (choice === 'overwrite') {
      const backup = join(ctx.work, 'backup', `round-${applyN}`, file.rel);
      await journal.act('file-overwrite', key, item => {
        const t = targetState(ctx.workspace, file.rel);
        if (t.kind !== 'file') throw new Refusal('target-unsafe', `${file.rel} is no longer a regular file`);
        let backupSha = item.backupSha;
        if (!backupSha) {
          backupSha = fileSha(t.path);
          mkdirSync(dirname(backup), { recursive: true, mode: 0o700 });
          copyFileSync(t.path, backup);
          journal.record(key, { backupSha, backup });
        }
        placeFile(src, ctx.workspace, file.rel, { replace: true });
        return { target: file.rel, sha: file.entry.sha256, backup, backupSha };
      }, item => (item.backupSha ? landed(file.rel)() : undefined));
      report.files.overwritten++;
    }
  }

  // 1b. harness memory, rules and skills into this user's harness home: absent → placed; identical → nothing; different →
  // the existing one stays and ours lands beside it as .v02 (no question: owner 12-04); a link or non-directory on the way
  // (a Bundle skill link) is never written through — the item stays a reference copy in v02-import/<pkg8>/
  for (const item of plan.harness) {
    const key = `harness:${item.entry.path}`;
    const src = join(pkg.dir, item.entry.path);
    const known = journal.items.get(key);
    const blocked = () => { copyOut(ctx, src, item.entry.path); report.harness.blocked.push(item.entry.path); };
    if (known?.state === 'skipped' || (!known && item.status === 'blocked')) { blocked(); continue; }
    if (!known && item.status === 'same') { report.harness.same++; continue; }
    const kind = known?.kind ?? (item.status === 'new' ? 'harness' : 'harness-v02');
    let rel = known?.target ?? (kind === 'harness' ? item.rel : `${item.rel}.v02`);
    if (!known && kind === 'harness-v02') {
      const t = targetState(ctx.home, rel);
      if (t.kind === 'file' && fileSha(t.path) === item.entry.sha256) { report.harness.same++; continue; }
      if (!['missing', 'missing-parent'].includes(t.kind)) rel = `${item.rel}.v02-${ctx.pkg8}`;
    }
    const landed = () => { const t = targetState(ctx.home, rel); return t.kind === 'file' && fileSha(t.path) === item.entry.sha256 ? { root: ctx.home, target: rel, sha: item.entry.sha256 } : undefined; };
    try {
      await journal.act(kind, key, () => ({ root: ctx.home, target: rel, sha: item.entry.sha256, dirs: placeFile(src, ctx.home, rel) }), landed);
      report.harness[kind === 'harness' ? 'written' : 'v02']++;
    } catch (error) {
      if (!(error instanceof Refusal) || !['target-appeared', 'target-unsafe'].includes(error.code)) throw error;
      journal.record(key, { kind, state: 'skipped', reason: error.code });
      blocked();
    }
  }

  // 3. scratch → v02-import/<pkg8>/scratch/ (goes with that directory on undo)
  if (plan.scratch.length) {
    await journal.act('scratch', 'scratch', () => {
      for (const entry of plan.scratch) placeFile(join(pkg.dir, entry.path), ctx.out, entry.path, { replace: true });
      return { target: `${ctx.outRel}/scratch`, count: plan.scratch.length };
    });
    report.scratch = plan.scratch.length;
  }

  // 4. sessions through the host; one it cannot use (422/413) stays a reference file, not a failure
  for (const session of plan.sessions) {
    if ((session.kind !== 'pi' && session.kind !== 'claude') || !pkg.manifest.entries.has(session.path)) continue;
    const key = `session:${session.path}`;
    if (journal.items.get(key)?.state === 'unusable') { report.sessions.unusable.push({ session: session.path, reason: journal.items.get(key).reason }); continue; }
    try {
      // a retry posts the same sourceKey again: the host answers the session it already made (MIG-VSESS §2.1)
      const done = await journal.act('session', key, () => importSession(ctx, session));
      if (done.created === false) report.sessions.existing++;
      else report.sessions.imported++;
    } catch (error) {
      if (!(error instanceof Refusal) || error.code !== 'session-unusable') throw error;
      copyOut(ctx, join(pkg.dir, session.path), session.path);
      journal.record(key, { kind: 'session', state: 'unusable', reason: error.message });
      report.sessions.unusable.push({ session: session.path, reason: error.message, reference: `${ctx.outRel}/${session.path}` });
    }
    for (const sidecar of session.sidecars ?? []) if (pkg.manifest.entries.has(sidecar)) copyOut(ctx, join(pkg.dir, sidecar), sidecar);
  }

  // 5–9. work items (parents first), comments, memories, forward-reference fixes, capsules — local mode only
  const idmap = new IdMap(plan.sourceProject);
  for (const item of journal.items.values()) {
    if (item.state === 'done' && ['wi', 'memory', 'comment'].includes(item.kind)) idmap.set(item.oldId, item.newId, item.oldSlug, item.newSlug);
  }
  const resumeRows = [];
  const depRows = [];
  let fix = null;
  let machine = null;
  if (data) {
    ctx.targetRepos = plan.workItems.length ? projectRepos(ctx, target) : null;
    const infos = capsuleInfos(ctx, pkg, plan);
    ctx.capsuleRepos = new Map([...infos].map(([id, info]) => [id, Object.keys(info?.capsule?.repos ?? {})]));
    const wanted = new Set([...plan.workItems.flatMap(wi => [wi.id, wi.slug]), ...plan.memories.map(m => m.id)]);
    const pf = (args, stdin) => ctx.pf(args, { stdin, profile: target.profile });
    const pendingFix = [];
    for (const wi of plan.workItems) {
      // `forward`: the body names work items or memories created later, so it is written again at the end; kept in the
      // journal because a resumed run has them all mapped already
      const done = await journal.act('wi', `wi:${wi.id}`, () => {
        const forward = idmap.pending(wi.content, wanted).length > 0;
        const created = pfOk(pf(['file', 'create', '--stdin'], JSON.stringify(createBody(ctx, plan, wi, idmap, target))), `pf file create (${wi.slug})`);
        return { oldId: wi.id, oldSlug: wi.slug, newId: created.id, newSlug: created.slug, forward };
      }, () => { const f = findImportedWi(ctx, wi, target); return f && { oldId: wi.id, oldSlug: wi.slug, ...f, forward: true }; });
      idmap.set(wi.id, done.newId, wi.slug, done.newSlug);
      if (done.forward) pendingFix.push(wi);
      report.workItems++;
    }
    // comments in thread order: a reply's target is an earlier comment of the same work item, so it is mapped already
    for (const comment of plan.comments) {
      const wiNew = idmap.ids.get(comment.work_item_id);
      const replyTo = comment.reply_to ? idmap.ids.get(comment.reply_to) : undefined;
      const note = comment.reply_to && !replyTo ? `原回复 ${comment.reply_to}` : '';
      const done = await journal.act('comment', `comment:${comment.id}`, () => {
        const made = pfOk(pf(['file', 'comment', wiNew, '--body', '-', ...(replyTo ? ['--reply-to', replyTo] : [])], commentBody(plan, comment, idmap, note)), `pf file comment (${comment.id})`);
        return { oldId: comment.id, newId: made.id };
      }, () => {
        const hit = (pf(['file', 'show', wiNew]).json?.comments ?? []).find(c => String(c.body ?? '').includes(`[v02:${comment.id}]`));
        return hit && { oldId: comment.id, newId: hit.id };
      });
      idmap.set(comment.id, done.newId);
      report.comments++;
    }
    // run notes: one comment per imported work item, after its comments (the notes' follow-ups may name any of them)
    for (const wi of plan.workItems) {
      const notes = plan.notesByWi.get(wi.id) ?? [];
      if (!notes.length) continue;
      const wiNew = idmap.ids.get(wi.id);
      await journal.act('notes-comment', `notes:${wi.id}`, () => {
        const made = pfOk(pf(['file', 'comment', wiNew, '--body', '-'], notesComment(ctx, plan, wi, notes, idmap)), `pf file comment (run notes of ${wi.slug})`);
        return { newId: made.id };
      }, () => {
        const hit = (pf(['file', 'show', wiNew]).json?.comments ?? []).find(c => String(c.body ?? '').includes(`[v02-notes:${wi.id}]`));
        return hit && { newId: hit.id };
      });
      report.noteComments++;
    }
    // memories, related ones first; a cycle's closing edge and a link outside the import are written into the body
    const cycleEdges = new Set(plan.cycles.map(([a, b]) => `${a}>${b}`));
    for (const memory of plan.memories) {
      const notes = [];
      const related = [];
      for (const r of memory.related) {
        if (idmap.ids.has(r)) related.push(idmap.ids.get(r));
        else if (cycleEdges.has(`${memory.id}>${r}`)) notes.push(`相关记忆 ${r} 与本条互相引用（环），见带标签 v02:${r} 的记忆。`);
        else notes.push(`相关记忆 ${r} 不在本次导入范围。`);
      }
      let workItem;
      if (memory.work_item_id) {
        workItem = idmap.ids.get(memory.work_item_id);
        if (!workItem) notes.push(`原关联工单 ${plan.byId.get(memory.work_item_id)?.slug ?? memory.work_item_id}（已关闭或未导入，见 ${ctx.outRel}/work-items/）。`);
      }
      const tags = memory.tags.filter(t => t && !t.includes(','));
      const content = memoryContent(plan, memory, idmap, notes);
      if (Buffer.byteLength(content) > MAX_MEMORY) {
        writeOut(ctx, `memories/${memory.id}.md`, referenceMemory(plan, memory));
        report.memoriesTooLarge.push({ memory: memory.id, reference: `${ctx.outRel}/memories/${memory.id}.md` });
        continue;
      }
      const done = await journal.act('memory', `memory:${memory.id}`, () => {
        const args = ['remember', '--project', target.project, '--type', memory.type, '--visibility', memory.visibility,
          '--tags', [...tags, 'v02-import', `v02-import:${ctx.pkg8}`, `v02:${memory.id}`].join(','),
          '--idempotency-key', `v02:${ctx.pkg8}:${applyN}:${memory.id}`,
          ...(memory.title ? ['--title', memory.title] : []), ...(related.length ? ['--related', related.join(',')] : []),
          ...(workItem ? ['--work-item', workItem] : []), '-'];
        // a retry sends the same idempotency key: AIHub answers the record it already wrote (MIG-G2 §2)
        const made = pfOk(pf(args, content), `pf remember (${memory.id})`);
        return { oldId: memory.id, newId: made.id };
      });
      idmap.set(memory.id, done.newId);
      report.memories++;
    }
    // a work item whose body named one created after it gets its body again, now fully rewritten
    for (const wi of pendingFix) {
      const newId = idmap.ids.get(wi.id);
      await journal.act('wi-fix', `wi-fix:${wi.id}`, () => {
        pfOk(pf(['file', 'edit', newId, '--content', '-'], createBody(ctx, plan, wi, idmap, target).content), `pf file edit (${wi.slug})`);
        return { newId };
      });
    }
    for (const dep of plan.deps) {
      const blocker = idmap.slugs.get(plan.byId.get(dep.blocking_wi_id)?.slug);
      const blocked = idmap.slugs.get(plan.byId.get(dep.blocked_wi_id)?.slug);
      if (blocker && blocked) depRows.push({ blocker, blocked });
    }
    // capsules → v02-import/<pkg8>/capsules/<slug>/chain.bundle, and the resume list
    const laneCache = new Map();
    for (const wi of plan.workItems) {
      const entry = plan.capsules.find(c => c.wi.id === wi.id)?.capsule;
      const base = { slug: wi.slug, goal: wi.goal, newId: idmap.ids.get(wi.id), newSlug: idmap.slugs.get(wi.slug), mode: 'adopt' };
      if (!entry) {
        resumeRows.push({ ...base, resumable: false, reason: NOT_STARTED.has(wi.status) ? 'v0.2 里还没开始执行，没有可续跑的进度' : '包里没有它的 capsule（导出前没有 pause）' });
        continue;
      }
      const rel = `capsules/${slugSafe(wi.slug)}/chain.bundle`;
      const check = resumeCheck(ctx, entry, infos.get(wi.id), laneCache, ctx.targetRepos);
      await journal.act('capsule', `capsule:${wi.id}`, () => { placeFile(join(pkg.dir, entry.path), ctx.out, rel, { replace: true }); return { target: `${ctx.outRel}/${rel}` }; });
      report.capsules++;
      resumeRows.push({ ...base, oldId: wi.id, ...check, bundle: `${ctx.outRel}/${rel}` });
    }
    const missing = [...new Set(resumeRows.flatMap(r => r.missingRepos ?? []))];
    if (missing.length) fix = repoFix(target, ctx.targetRepos, missing, plan.repoUrls);
    // reference markdown: every work item (the history of the imported ones too), team messages, other projects' memories
    for (const wi of plan.allWorkItems) writeOut(ctx, `work-items/${slugSafe(wi.slug)}.md`, referenceWi(ctx, plan, wi, idmap));
    for (const conv of plan.conversations) writeOut(ctx, `messages/${conv.id}.md`, referenceConversation(plan, conv));
    for (const m of plan.otherMemories) writeOut(ctx, `memories/${m.id}.md`, referenceMemory(plan, m));
    report.references = plan.allWorkItems.length + plan.conversations.length + plan.otherMemories.length;
  } else if (manifest.source.mode === 'external' && target) {
    for (const wi of externalRows(ctx, manifest, target, me.id)) {
      resumeRows.push({ slug: wi.slug, id: wi.id, goal: wi.goal ?? null, lane: wi.lane ?? null, step: wi.step ?? null, mode: 'end-session', resumable: true });
    }
    if (resumeRows.length) machine = hostMachine(ctx, target.profile);
  }
  // 10. the repositories, after the data: cloned to the same commits, unpushed commits on top (a failed clone is a row)
  await importRepos(ctx, pkg, plan, report);
  // 11. the old machine's environment snapshot, for the rebuild to compare against; the credentials to log in again
  report.environment = manifest.environment && pkg.manifest.entries.has(manifest.environment)
    ? (copyOut(ctx, join(pkg.dir, manifest.environment), 'environment-snapshot.json'), { snapshot: `${ctx.outRel}/environment-snapshot.json` }) : null;
  report.credentials = manifest.credentials;
  writeOut(ctx, 'RESUME.md', resumeMd(ctx, resumeRows, depRows, target?.profile, fix, report, machine));
  writeAtomic(join(ctx.work, 'idmap.json'), JSON.stringify(idmap.toJSON(), null, 2));
  const result = { ok: true, command: 'apply', importId: ctx.importId, applyN, target, report,
    binding: { ok: binding.ok, problems: binding.problems },
    resume: resumeRows.map(r => ({ slug: r.slug, newSlug: r.newSlug ?? null, id: r.newId ?? r.id ?? null, oldId: r.oldId ?? null, mode: r.mode,
      resumable: r.resumable, reason: r.reason ?? null, lane: r.lane ?? null, step: r.step ?? null, done: r.done ?? [], bundle: r.bundle ?? null,
      needRepos: r.needRepos ?? [], missingRepos: r.missingRepos ?? [] })),
    repoFix: fix,
    repoUrls: plan.repoUrls,
    deps: depRows,
    paths: { output: ctx.outRel, resume: `${ctx.outRel}/RESUME.md`, idmap: join(ctx.work, 'idmap.json') } };
  journal.saveState({ status: 'done', doneAt: new Date().toISOString(), result });
  // the unpacked package is no longer needed (an import after undo unpacks again)
  rmSync(join(ctx.work, 'pkg'), { recursive: true, force: true });
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// resume (MIG02c §5, MIG-G1): one imported work item's capsule adopted with `pf submit <W'> --adopt-capsule`

/** The newest failure the daemon recorded for W': a rejected/failed/blocked event's text, else the blocked note. */
function failureReason(snap, wi) {
  for (const e of [...(snap.events ?? [])].reverse()) {
    if (!/reject|fail|block/i.test(e?.kind ?? '')) continue;
    const text = e.body?.error ?? e.body?.note ?? e.body?.reason ?? e.body?.detail;
    if (text) return `${e.kind}: ${text}`;
  }
  return snap.execution?.blocked?.reason ?? wi.waiting_on ?? `工单进了 ${wi.status}`;
}

/**
 * Where the adoption of ROW's capsule stands, read only (`pf file show` + `pf watch --once`), with one rule for every
 * answer `pf submit --adopt-capsule` gave — accepted, DAEMON-409 because this machine's auto-pull claimed first, or
 * ADOPT_NOT_IN_PREPARATION on a retry (MIG-G1; MIG-E D4: an accepted claim is not yet an adoption):
 *   confirmed   — this machine holds W' with the chain's lane and the chain is the imported one (a capsule_adopted
 *                 event of the v0.2 work item, or the execution at the interrupted step / past the done ones);
 *   failed      — W' went blocked, failed or canceled (the claim's adoption failed): the reason the daemon recorded;
 *   pending     — queued on this daemon: the adoption happens when it is claimed, later;
 *   unconfirmed — held by another machine, not bound to the lane, or nothing settled within tries × waitMs.
 */
async function settleAdoption(ctx, row, target, { tries = 30, waitMs = 3000 } = {}) {
  let last = '';
  for (let attempt = 1; ; attempt++) {
    const shown = ctx.pf(['file', 'show', row.id], { profile: target.profile });
    if (shown.exit !== 0) return { state: 'unconfirmed', reason: `读不到工单：${shown.code ?? ''} ${shown.detail}`.trim() };
    const wi = shown.json ?? {};
    const watched = ctx.pf(['watch', row.id, '--once'], { profile: target.profile });
    if (watched.exit !== 0) return { state: 'unconfirmed', reason: `pf watch：${watched.code ?? ''} ${watched.detail}`.trim() };
    const snap = watched.json ?? {};
    if (['parked', 'failed', 'canceled'].includes(wi.status) || snap.execution?.workflow_status === 'blocked' || snap.execution?.blocked) {
      return { state: 'failed', reason: failureReason(snap, wi) };
    }
    if (row.lane && wi.bundle_name !== row.lane) return { state: 'unconfirmed', reason: `工单没有绑定 lane ${row.lane}（AIHub 状态 ${wi.status}）` };
    if (!snap.job && snap.queued) return { state: 'pending' };
    if (!snap.job && wi.status === 'running') return { state: 'unconfirmed', reason: '工单在运行，但不是本机领的' };
    const exec = snap.execution;
    if (snap.job && (snap.events ?? []).some(e => e?.kind === 'capsule_adopted' && (!e.body?.source_work_item || e.body.source_work_item === row.oldId))) {
      return { state: 'confirmed', placement: 'claimed', evidence: 'capsule_adopted' };
    }
    if (snap.job && exec && ((row.step && exec.current_step === row.step) || (row.done ?? []).some(id => exec.steps?.[id]?.status === 'done'))) {
      return { state: 'confirmed', placement: 'claimed', evidence: 'execution' };
    }
    last = snap.job ? '本机已接手，还看不到接链完成' : `本机没有接手它（AIHub 状态 ${wi.status}）`;
    if (attempt >= tries) return { state: 'unconfirmed', reason: tries > 1 ? `${last}（等了 ${Math.round(tries * waitMs / 1000)} 秒）` : last };
    await sleep(waitMs);
  }
}

export async function resume(ctx, ref) {
  const st = ctx.journal.state;
  if (!ref) throw new Refusal('usage', 'usage: import-v02.mjs resume <import.json> <新工单 slug 或 id | 原 slug>');
  if (!st || st.status === 'undone') throw new Refusal('not-imported', '这个包没有导入（或已撤销），没有可续跑的工单。');
  if (st.status !== 'done') throw new Refusal('apply-unfinished', '导入还没做完：先把 apply 做完（原样重跑同一条命令），再续跑。');
  const rows = st.result?.resume ?? [];
  const row = rows.find(r => [r.newSlug, r.id, r.slug, r.oldId].includes(ref));
  if (!row) throw new Refusal('unknown-work-item', `续跑清单里没有 ${ref}`);
  const name = row.newSlug ?? row.slug;
  if (row.mode !== 'adopt') throw new Refusal('external-resume', `${name} 在团队 AIHub 上：照 RESUME.md 执行 pf ops end-session 与 pf submit。`);
  const key = `adopt:${row.oldId}`;
  const known = ctx.journal.items.get(key);
  const summary = { ok: true, command: 'resume', slug: row.slug, newSlug: row.newSlug, id: row.id };
  if (known?.state === 'done') return { ...summary, already: 'resumed', placement: known.placement ?? null };
  if (known?.state === 'unfit') throw new Refusal('adopt-lane-unfit', `${name} 保持登记工单：本机的 lane 续跑不了这条链（${known.detail}）`, known.extra);
  if (known?.state === 'chain-not-empty') throw new Refusal('adopt-chain-not-empty', `${name} 在 AIHub 上的链已有别的历史，绝不覆盖：它已进 blocked，只能 pf cancel ${name}`, known.extra);
  if (known?.state === 'damaged') throw new Refusal('adopt-damaged', `${name} 的 capsule 损坏（${known.detail}），只能参考 work-items/ 下的记录重新做`);
  if (!row.bundle) throw new Refusal('not-resumable', `${name} 不能续跑：${row.reason}`);
  if (row.resumable === false && !row.missingRepos?.length) throw new Refusal('not-resumable', `${name} 不能续跑：${row.reason}`);
  const target = st.target;
  // the repos are checked now: the user may have added them to the project since the import
  if (row.needRepos?.length) {
    const repos = projectRepos(ctx, target);
    const missing = repos ? row.needRepos.filter(n => !repos.has(n)) : [];
    if (missing.length) {
      const fix = repoFix(target, repos, missing, st.result?.repoUrls);
      throw new Refusal('repos-missing', `${name} 先不续跑：目标项目缺少仓库 ${missing.join('、')}（否则领取报 DAEMON-507、工单进 blocked）。补仓库要项目维护者或管理员。`,
        { missing: fix.missing, command: fix.command });
    }
  }
  const bundle = join(ctx.workspace, row.bundle);
  if (!lstatOrNull(bundle)?.isFile()) throw new Refusal('not-resumable', `${row.bundle} 不在了`);
  // success is reported only once the adoption has settled (settleAdoption), whatever pf answered
  const settled = async (pfSaid, adopt) => {
    const c = await settleAdoption(ctx, row, target);
    if (c.state === 'confirmed') return { placement: c.placement, confirmed: true, evidence: c.evidence, adopt: adopt ?? null };
    if (c.state === 'failed') {
      throw new Refusal('adopt-failed', `${name} 接链失败，工单已进 blocked：${c.reason}。修好原因（例如主机的 git 身份）后运行 pf answer ${name} --text "继续"，再运行一次本命令核对`);
    }
    if (c.state === 'pending') throw new Refusal('adopt-pending', `${name} 已提交，正在本机排队：接链在领取时才发生，稍后再运行一次本命令核对`);
    throw new Refusal('adopt-unconfirmed', `${name}：${pfSaid ? `pf 答 ${pfSaid}，而` : ''}核对不到它已在本机接链运行（${c.reason}）`);
  };
  const confirm = async () => {
    const c = await settleAdoption(ctx, row, target, { tries: 1 });
    return c.state === 'confirmed' ? { placement: c.placement, confirmed: true, evidence: c.evidence } : undefined;
  };
  const done = await ctx.journal.act('adopt', key, async () => {
    const run = ctx.pf(['submit', row.id, '--adopt-capsule', bundle], { profile: target.profile });
    if (run.exit === 0) return settled(null, run.json?.adopt);
    const extra = envelope(run.stderr)?.extra ?? {};
    const stop = (state, code, detail) => {
      ctx.journal.record(key, { state, detail: run.detail, extra });
      throw new Refusal(code, detail, extra);
    };
    if (run.reason === 'ADOPT_LANE_UNFIT') stop('unfit', 'adopt-lane-unfit', `${name} 保持登记工单：本机的 lane 续跑不了这条链（${run.detail}）`);
    if (run.reason === 'ADOPT_CHAIN_NOT_EMPTY') stop('chain-not-empty', 'adopt-chain-not-empty', `${name} 在 AIHub 上的链已有别的历史，绝不覆盖：它已进 blocked，只能 pf cancel ${name}`);
    if (run.code === 'DAEMON-400') stop('damaged', 'adopt-damaged', `${name} 的 capsule 损坏（${run.detail}），只能参考 work-items/ 下的记录重新做`);
    if (run.reason === 'ADOPT_LANE_MISMATCH') throw new Refusal('adopt-lane-mismatch', `${name} 已绑定了别的 lane（${run.detail}）：导入的登记工单不要手动绑 lane`, extra);
    if (run.code === 'DAEMON-507') throw new Refusal('repos-missing', `${name} 领取时缺仓库（${run.detail}），已进 blocked：补好仓库后 pf answer ${name} --text "继续"`, extra);
    // the claim lost to this machine's auto-pull, or W' started already (ADOPT_NOT_IN_PREPARATION): the same settling rule
    if (run.code === 'DAEMON-409') return settled(run.detail);
    throw new Refusal('pf-failed', `pf submit --adopt-capsule (${name}): ${run.code ? `${run.code}: ` : ''}${run.detail}`, { pfCode: run.code ?? null, exit: run.exit });
  }, confirm);
  return { ...summary, placement: done.placement ?? null, adopt: done.adopt ?? null, confirmed: done.confirmed === true, evidence: done.evidence ?? null };
}

// ---------------------------------------------------------------------------------------------------------------
// undo (MIG02c §7): reverse order, only what this import wrote and nobody changed; changed items are kept and named

/** A file this import placed (workspace files; harness items under the HOME they were placed in: `root`). */
function undoFile(ctx, item) {
  const root = item.root ?? ctx.workspace;
  const t = targetState(root, item.target);
  if (t.kind === 'missing' || t.kind === 'missing-parent') { removeEmptyDirs(root, item.dirs ?? []); return { state: 'undone' }; }
  if (t.kind !== 'file' || fileSha(t.path) !== item.sha) return { state: 'kept', reason: '导入后被改动过' };
  if (item.kind === 'file-overwrite') {
    if (!item.backup || !existsSync(item.backup) || fileSha(item.backup) !== item.backupSha) return { state: 'kept', reason: '找不到覆盖前的备份' };
    placeFile(item.backup, root, item.target, { replace: true });
    return { state: 'undone' };
  }
  unlinkSync(t.path);
  removeEmptyDirs(root, item.dirs ?? []);
  return { state: 'undone' };
}

function undoRepo(ctx, item) {
  const dest = join(ctx.workspace, item.target);
  if (!lstatOrNull(dest)) return { state: 'undone' };
  if (item.mode === 'clone') {
    let same = false;
    try { same = refsDigest(dest) === item.refs && statusDigest(dest) === item.status; } catch { /* not a repo any more: kept */ }
    if (!same) return { state: 'kept', reason: '仓库在导入后有新提交或改动' };
    rmSync(dest, { recursive: true, force: true });
    return { state: 'undone' };
  }
  const moved = [];
  for (const { ref, sha } of item.created ?? []) {
    const run = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', dest, 'update-ref', '-d', ref, sha], { encoding: 'utf8' });
    if (run.status !== 0 && spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', dest, 'rev-parse', '--verify', '--quiet', ref]).status === 0) moved.push(ref);
  }
  return moved.length ? { state: 'kept', reason: `分支 ${moved.join(', ')} 在导入后被移动过` } : { state: 'undone' };
}

async function undoSession(ctx, item, listed) {
  const known = listed?.get(item.sid);
  if (known?.state === 'missing') return { state: 'undone' };
  const answer = await hostCall(ctx, 'DELETE', `/sessions/${encodeURIComponent(item.sid)}`);
  if (answer.status === 200 || answer.status === 404) return { state: 'undone' };
  return { state: 'kept', reason: answer.body.code === 'session-running' ? '会话正在运行' : answer.body.code === 'session-changed' ? '会话在导入后有新消息或改动' : `主机答 ${answer.status} ${answer.body.code ?? ''}`.trim() };
}

function undoWorkItem(ctx, item, profile) {
  const shown = ctx.pf(['file', 'show', item.newId], { profile });
  if (shown.exit !== 0) return shown.code?.endsWith('-404') ? { state: 'undone' } : { state: 'kept', reason: `读不到工单：${shown.code ?? ''} ${shown.detail}`.trim() };
  const wi = shown.json ?? {};
  if (wi.status === 'canceled') return { state: 'undone' };
  if (!NOT_STARTED.has(wi.status) || wi.bundle_name || wi.session_fingerprint) return { state: 'kept', reason: '已开始续跑（绑定了 lane 或被领取过）' };
  const canceled = ctx.pf(['cancel', item.newId], { profile });
  return canceled.exit === 0 ? { state: 'undone' } : { state: 'kept', reason: `取消失败：${canceled.code ?? ''} ${canceled.detail}`.trim() };
}

function undoMemory(ctx, item, me, profile) {
  const shown = ctx.pf(['memory', 'show', item.newId], { profile });
  if (shown.exit !== 0) return shown.code === 'MEM-404' ? { state: 'undone' } : { state: 'kept', reason: `读不到记忆：${shown.code ?? ''} ${shown.detail}`.trim() };
  const m = shown.json ?? {};
  if (m.owner_user_id !== me || !(m.tags ?? []).includes(`v02-import:${ctx.pkg8}`)) return { state: 'kept', reason: '作者不是本人或没有本次导入的标签' };
  const redacted = ctx.pf(['memory', 'redact', item.newId], { profile });
  if (redacted.exit === 0 || redacted.code === 'MEM-404') return { state: 'undone' };
  return { state: 'kept', reason: `删除失败：${redacted.code ?? ''} ${redacted.detail}`.trim() };
}

/** Removes what this import wrote under v02-import/<pkg8>/; the uploaded package and import.json stay (re-import). */
function undoOut(ctx) {
  if (!lstatOrNull(ctx.out)) return { state: 'undone' };
  const keep = [ctx.packagePath, ctx.importPath];
  for (const name of readdirSync(ctx.out)) {
    const path = join(ctx.out, name);
    if (keep.some(k => k === path || k.startsWith(`${path}${sep}`))) continue;
    rmSync(path, { recursive: true, force: true });
  }
  return { state: 'undone' };
}

export async function undo(ctx) {
  const journal = ctx.journal;
  if (!journal.state) throw new Refusal('not-imported', '这个包还没有导入过，没有可撤销的内容。');
  // a second undo retries what the first one kept (a session the host could not reach, say); nothing left = done
  const items = [...journal.items.values()].filter(item => item.state === 'done' || item.state === 'kept').reverse();
  if (journal.state.status === 'undone' && !items.length) return { ok: true, command: 'undo', already: 'undone', detail: '这次导入已经撤销过了。' };
  if (journal.state.status === 'applying') throw new Refusal('apply-unfinished', '导入还没做完：先把 apply 做完（原样重跑同一条命令），再撤销。');
  journal.saveState({ status: 'undoing' });
  const profile = journal.state.target?.profile;
  const me = items.some(item => item.kind === 'memory') ? whoami(ctx, profile).id : null;
  let listed = null;
  let hostDown = null;
  if (items.some(item => item.kind === 'session')) {
    try {
      const answer = await hostCall(ctx, 'GET', '/sessions');
      if (answer.status === 200) listed = new Map((answer.body.sessions ?? []).map(s => [s.sessionId, s]));
      else hostDown = `主机的导入接口答 ${answer.status} ${answer.body.code ?? ''}（令牌可能已失效，重新接收这个包后再撤销一次）`.trim();
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      hostDown = error.message;
    }
  }
  const kept = [];
  const counts = {};
  for (const item of items) {
    let outcome;
    switch (item.kind) {
      case 'file': case 'file-v02': case 'file-overwrite': case 'harness': case 'harness-v02': outcome = undoFile(ctx, item); break;
      case 'repo': outcome = undoRepo(ctx, item); break;
      case 'session': outcome = hostDown ? { state: 'kept', reason: hostDown } : await undoSession(ctx, item, listed); break;
      case 'wi': outcome = undoWorkItem(ctx, item, profile); break;
      case 'memory': outcome = undoMemory(ctx, item, me, profile); break;
      case 'dir': outcome = undoOut(ctx); break;
      default: outcome = { state: 'undone' }; // comments, the run notes' comment and body fixes go with their work item; scratch and capsules with v02-import/<pkg8>/
    }
    journal.record(item.key, outcome);
    counts[item.kind] ??= { undone: 0, kept: 0 };
    counts[item.kind][outcome.state]++;
    if (outcome.state === 'kept') kept.push({ kind: item.kind, target: item.target ?? item.newSlug ?? item.newId ?? item.key, reason: outcome.reason });
  }
  // the token goes last, and only when no imported session is left that a later undo could still remove
  let tokenRevoked = false;
  if (!hostDown && !kept.some(k => k.kind === 'session') && existsSync(ctx.tokenFile)) {
    const answer = await hostCall(ctx, 'DELETE', '/token');
    tokenRevoked = answer.status === 200;
  }
  journal.saveState({ status: 'undone', undoneAt: new Date().toISOString() });
  return { ok: true, command: 'undo', importId: ctx.importId, counts, kept, tokenRevoked };
}

// ---------------------------------------------------------------------------------------------------------------
// entry

export async function main(argv, env = process.env) {
  const [command, importPath, ...rest] = argv;
  try {
    const flags = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--decisions' && rest[i + 1]) flags.decisions = rest[++i];
      else if (command === 'resume' && !flags.ref && !rest[i].startsWith('--')) flags.ref = rest[i];
      else throw new Refusal('usage', `unknown argument ${rest[i]}`);
    }
    if (!['inspect', 'apply', 'resume', 'undo'].includes(command)) throw new Refusal('usage', 'usage: import-v02.mjs <inspect|apply|resume|undo> <import.json> […]');
    const ctx = loadContext(importPath, env);
    const out = command === 'inspect' ? await inspect(ctx, flags.decisions) : command === 'apply' ? await apply(ctx, flags.decisions)
      : command === 'resume' ? await resume(ctx, flags.ref) : await undo(ctx);
    return { code: 0, out };
  } catch (error) {
    if (error instanceof Refusal) return { code: 1, out: { ok: false, code: error.code, detail: error.message, ...(error.extra ? { extra: error.extra } : {}) } };
    return { code: 2, out: { ok: false, code: 'internal', detail: error?.stack ?? String(error) } };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { code, out } = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  process.exitCode = code;
}
