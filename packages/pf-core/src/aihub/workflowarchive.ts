// workflowarchive.ts — one version's archive in the AIHub workflow registry
// (polyforge#286 dev.31 REG-HUB; Go: internal/aihub/core/workflows.go).
//
// The archive is the lane directory's files as the capsule snapshot's
// content hash reads them (workflow/snapshot.ts contentHash): sorted by
// path in Go's byte order, each `<len>:<path>\0<len>:` then the bytes, the
// lengths in canonical decimal. Its sha256 is therefore the lane
// directory's content hash ("sha256:<hex>", lane-relative paths): a host
// can hash a lane directory with contentHash and a downloaded archive with
// workflowArchiveHash and compare. AIHub recomputes the hash of every
// published archive and applies the same limits and layout rule as
// checkWorkflowFiles; it never parses a lane.
//
// The layout is the authoring one (the workflow editor's): workflow.yaml,
// README.md, steps|skills|fragments/<file>.md, tests/<file>.yaml,
// scripts/<file>.py. `_shared` never enters an archive (it is the
// executing host's Bundle); a symbolic link cannot be expressed (a
// publisher refuses one before encoding).

import { createHash } from 'node:crypto';
import { compareGo } from '../gostd/text.ts';

/** The per-version limits: the file bytes summed, the file count, one file's bytes (over → CORE-413). */
export const WORKFLOW_MAX_BYTES = 1 << 20;
export const WORKFLOW_MAX_FILES = 200;
export const WORKFLOW_MAX_FILE_BYTES = 256 << 10;

/** A public workflow's name: the lane name rule. */
export const WORKFLOW_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

const fileName = '[A-Za-z0-9][A-Za-z0-9._-]{0,63}';
/** The authoring layout: a path an archive may carry. */
export const WORKFLOW_LAYOUT: readonly RegExp[] = [
  /^workflow\.yaml$/,
  /^README\.md$/,
  new RegExp(`^steps/${fileName}\\.md$`),
  new RegExp(`^skills/${fileName}\\.md$`),
  new RegExp(`^fragments/${fileName}\\.md$`),
  new RegExp(`^tests/${fileName}\\.yaml$`),
  new RegExp(`^scripts/${fileName}\\.py$`),
];

/** A schedule's layout: its definition, a README and its check scripts. */
export const SCHEDULE_LAYOUT: readonly RegExp[] = [
  /^schedule\.yaml$/,
  /^README\.md$/,
  new RegExp(`^scripts/${fileName}\.(py|sh)$`),
];

/** One file of a version: its lane-relative slash path and bytes. */
export interface WorkflowArchiveFile {
  path: string;
  bytes: Uint8Array;
}

/**
 * checkWorkflowFiles: the first reason files cannot be one version of kind (layout, its definition file, duplicates,
 * limits), null when they can.
 */
export function checkWorkflowFiles(files: readonly WorkflowArchiveFile[], kind: 'lane' | 'schedule' = 'lane'): string | null {
  const layout = kind === 'schedule' ? SCHEDULE_LAYOUT : WORKFLOW_LAYOUT;
  const def = kind === 'schedule' ? 'schedule.yaml' : 'workflow.yaml';
  const layoutText = kind === 'schedule' ? 'schedule.yaml, README.md, scripts/<file>.py|.sh'
    : 'workflow.yaml, README.md, steps|skills|fragments/<file>.md, tests/<file>.yaml, scripts/<file>.py';
  if (files.length > WORKFLOW_MAX_FILES) return `${files.length} files: a version carries at most ${WORKFLOW_MAX_FILES}`;
  const seen = new Set<string>();
  let total = 0;
  for (const f of files) {
    if (!layout.some((re) => re.test(f.path))) return `${JSON.stringify(f.path)} is outside the authoring layout (${layoutText})`;
    if (seen.has(f.path)) return `${JSON.stringify(f.path)} appears twice`;
    seen.add(f.path);
    if (f.bytes.length > WORKFLOW_MAX_FILE_BYTES) return `${f.path} is ${f.bytes.length} bytes: one file carries at most ${WORKFLOW_MAX_FILE_BYTES}`;
    total += f.bytes.length;
  }
  if (total > WORKFLOW_MAX_BYTES) return `the files sum to ${total} bytes: a version carries at most ${WORKFLOW_MAX_BYTES}`;
  if (!seen.has(def)) return `${def} is missing`;
  return null;
}

/** encodeWorkflowArchive: the archive of files (sorted here); a duplicate path throws. */
export function encodeWorkflowArchive(files: readonly WorkflowArchiveFile[]): Buffer {
  const sorted = [...files].sort((a, b) => compareGo(a.path, b.path));
  const parts: Buffer[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const f = sorted[i]!;
    if (i > 0 && sorted[i - 1]!.path === f.path) throw new Error(`workflow archive: ${JSON.stringify(f.path)} appears twice`);
    const rel = Buffer.from(f.path, 'utf8');
    parts.push(Buffer.from(`${rel.length}:`), rel, Buffer.from(`\0${f.bytes.length}:`), Buffer.from(f.bytes));
  }
  return Buffer.concat(parts);
}

/** readLength: the canonical decimal at data[at] up to the separator; [value, the index after it]. */
function readLength(data: Uint8Array, at: number, sep: number): [number, number] {
  let i = at;
  while (i < data.length && data[i]! >= 0x30 && data[i]! <= 0x39 && i - at < 10) i++;
  if (i === at || i >= data.length || data[i] !== sep) throw new Error(`workflow archive: a malformed length at byte ${at}`);
  const text = Buffer.from(data.subarray(at, i)).toString('latin1');
  if (text.length > 1 && text[0] === '0') throw new Error(`workflow archive: a non-canonical length at byte ${at}`);
  return [Number(text), i + 1];
}

/** decodeWorkflowArchive: the files of an archive, strictly (canonical lengths, paths strictly ascending); a malformed one throws. */
export function decodeWorkflowArchive(archive: Uint8Array): WorkflowArchiveFile[] {
  const out: WorkflowArchiveFile[] = [];
  let at = 0;
  while (at < archive.length) {
    const [plen, p0] = readLength(archive, at, 0x3a);
    if (plen === 0 || p0 + plen > archive.length) throw new Error(`workflow archive: a path overruns the archive at byte ${at}`);
    const path = Buffer.from(archive.subarray(p0, p0 + plen)).toString('utf8');
    if (archive[p0 + plen] !== 0) throw new Error(`workflow archive: no NUL after ${JSON.stringify(path)}`);
    const [blen, b0] = readLength(archive, p0 + plen + 1, 0x3a);
    if (b0 + blen > archive.length) throw new Error(`workflow archive: ${JSON.stringify(path)}'s bytes overrun the archive`);
    if (out.length > 0 && compareGo(out[out.length - 1]!.path, path) >= 0) {
      throw new Error(`workflow archive: ${JSON.stringify(path)} is out of order or repeated`);
    }
    out.push({ path, bytes: archive.subarray(b0, b0 + blen) });
    at = b0 + blen;
  }
  return out;
}

/** workflowArchiveHash: the archive's content hash, "sha256:<hex>". */
export function workflowArchiveHash(archive: Uint8Array): string {
  return 'sha256:' + createHash('sha256').update(archive).digest('hex');
}
