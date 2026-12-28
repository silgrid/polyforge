import { mustRun, run } from './helpers.ts';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** An oversize asset that a later upstream commit deletes: reachable from the upstream head, absent from the tree. Answers the upstream head. */
export function w39Origin(origin: string, assetBytes: number, upstreamCommits: number): string {
  const r = run('git', 'init', '-q', '-b', 'main', origin);
  if (!r.ok) assert.fail(`task origin init: ${r.out}`);
  fs.writeFileSync(path.join(origin, 'hello.txt'), 'hello\n', { mode: 0o644 });
  fs.writeFileSync(path.join(origin, 'streamlit_app.mp4'), Buffer.alloc(assetBytes, 7), { mode: 0o644 });
  mustRun('git', '-C', origin, 'add', '-A');
  mustRun('git', '-C', origin, 'commit', '-q', '-m', 'upstream: add the asset');
  mustRun('git', '-C', origin, 'rm', '-q', 'streamlit_app.mp4');
  mustRun('git', '-C', origin, 'commit', '-q', '-m', 'upstream: delete the asset');
  for (let i = 0; i < upstreamCommits; i++) {
    fs.writeFileSync(path.join(origin, `upstream-${i}.txt`), 'upstream\n', { mode: 0o644 });
    mustRun('git', '-C', origin, 'add', '-A');
    mustRun('git', '-C', origin, 'commit', '-q', '-m', `upstream: change ${i}`);
  }
  return mustRun('git', '-C', origin, 'rev-parse', 'HEAD').trim();
}

export function w39MoveUpstream(origin: string, n: number): void {
  fs.writeFileSync(path.join(origin, `upstream-move-${n}.txt`), 'moved\n', { mode: 0o644 });
  mustRun('git', '-C', origin, 'add', '-A');
  mustRun('git', '-C', origin, 'commit', '-q', '-m', 'upstream: move');
}
