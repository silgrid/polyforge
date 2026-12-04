// Go: internal/polyforge/gitops/oversize.go (polyforge#286 dev.29 D3b).
//
// The capsule chain's blob-size guard: before every chain commit a file over
// capsule.MaxBlobBytes is left out (info/exclude block or index removal) and
// listed in capsule.OversizeManifest; a push the hub still refuses for size
// answers an OversizeRefusal naming the paths and the unpushed range.

import { go, type GoType } from '@polyforge/pf-core/contract';

/** The event raised when a chain commit leaves files out for their size (body: files, limit, manifest). */
export const EventChainOversizeLeftOut = 'chain_oversize_left_out';

/** One file left out of the capsule chain for its size (JSON field names, Go order). */
export interface OversizeFile {
  path: string;
  size: number;
  /** "" / absent when the file could not be read */
  sha256?: string;
  /** mtime, RFC 3339 nanoseconds, UTC */
  modified: string;
}
export const OversizeFile: GoType<OversizeFile> = go.struct('gitops.OversizeFile', () => [
  go.field('path', go.string),
  go.field('size', go.int),
  go.field('sha256', go.string, 'omitempty'),
  go.field('modified', go.string),
]);

/** One blob a chain push was refused for, resolved against the unpushed range. */
export interface RefusedBlob {
  /** "" when no commit of the range names it */
  path: string;
  blob: string;
  size: number;
  /** the oldest commit of the range that records the blob at path */
  commit?: string;
}
export const RefusedBlob: GoType<RefusedBlob> = go.struct('gitops.RefusedBlob', () => [
  go.field('path', go.string),
  go.field('blob', go.string),
  go.field('size', go.int),
  go.field('commit', go.string, 'omitempty'),
]);

/**
 * A chain push the hub refused for its blob size limit, resolved to the
 * refused blobs' paths and commits and the unpushed range. Its cause is the
 * push's own error, so every classifier of push errors reads it unchanged.
 */
export class OversizeRefusal extends Error {
  readonly limit: number;
  /** `<pushed>..<head>`, or `<head>` when nothing of the chain was pushed yet */
  readonly range: string;
  readonly blobs: RefusedBlob[];
  /** the push's own error (git's output included) */
  readonly push: Error | null;
  constructor(limit: number, range: string, blobs: RefusedBlob[], push: Error | null) {
    super('', push ? { cause: push } : undefined);
    this.name = 'OversizeRefusal';
    this.limit = limit;
    this.range = range;
    this.blobs = blobs;
    this.push = push;
    throw new Error('unimplemented: OversizeRefusal');
  }

  /** The refusal in one sentence, naming every path and the range. */
  summary(): string {
    throw new Error('unimplemented: OversizeRefusal.summary');
  }
}

/** Answers the structured facts a push_failed event carries beside its error: { range, oversize } for a size refusal; null otherwise. */
export function pushFailureFacts(err: unknown): Record<string, unknown> | null {
  void err;
  throw new Error('unimplemented: pushFailureFacts');
}
