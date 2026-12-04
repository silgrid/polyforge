// goxval.ts — the Go side of the D1a cross-implementation tests
// (polyforge#286 dev.29 D1a, gate G4): conformance/go/d1astatexval is
// built once per test process with GOWORK=off and run with one JSON
// request on stdin. The tests that need it are skipped, visibly, only when
// `go` is not on PATH.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

/** Why the Go side cannot run here ("" = it can). */
export const goSkip: string = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0 ? '' : 'go is not on PATH: the Go side of the cross-implementation test cannot be built';

let bin = '';

/** Builds the tool on first use and answers its path. */
function tool(): string {
  if (bin !== '') return bin;
  const dir = mkdtempSync(join(tmpdir(), 'd1a-xval-bin-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'd1astatexval');
  const r = spawnSync('go', ['build', '-o', out, './conformance/go/d1astatexval'], {
    cwd: repoRoot,
    env: { ...process.env, GOWORK: 'off' },
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`go build d1astatexval failed (${r.status}): ${r.stderr}`);
  bin = out;
  return bin;
}

/** Runs one request through the Go tool and answers its decoded JSON answer. */
export function goRun(req: Record<string, unknown>): Record<string, any> {
  const r = spawnSync(tool(), [], { input: JSON.stringify(req), encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`d1astatexval ${String(req['op'])} failed (${r.status}): ${r.stderr}`);
  return JSON.parse(r.stdout) as Record<string, any>;
}
