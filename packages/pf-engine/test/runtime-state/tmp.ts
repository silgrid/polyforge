// tmp.ts — the D1a tests' temp dirs (polyforge#286 dev.29 D1a): every dir
// made here is removed when the test file's run ends.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

const made: string[] = [];

// registered at import, so it is the test file's own after hook (one
// registered inside a test would run after that test only)
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A fresh temp dir under the OS temp dir, removed after the file's tests. */
export function tmp(prefix = 'd1a-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}
