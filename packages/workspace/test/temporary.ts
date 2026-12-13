import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
