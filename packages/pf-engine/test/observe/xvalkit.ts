// xvalkit.ts — the D3d cross-implementation kit (polyforge#286 dev.29, gate G4): builds conformance/go/d3dxval
// with GOWORK=off (once per test process), runs a request through it, and a small seeded generator.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
export const goOnPath = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;
export const skipNoGo = goOnPath ? false : 'go is not on PATH — the Go↔TS cross-check did NOT run';

let bin: string | undefined;
let binDir: string | undefined;

/** Builds d3dxval (GOWORK=off) into a temp dir, once per process. */
export function goTool(): string {
  if (bin) return bin;
  binDir = mkdtempSync(join(tmpdir(), 'd3d-xval-bin-'));
  const out = join(binDir, 'd3dxval');
  const r = spawnSync('go', ['build', '-o', out, './conformance/go/d3dxval'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, GOWORK: 'off' },
  });
  if (r.status !== 0) throw new Error(`go build d3dxval failed:\n${r.stderr}`);
  bin = out;
  process.on('exit', () => {
    if (binDir) rmSync(binDir, { recursive: true, force: true });
  });
  return bin;
}

export type Answer = Record<string, any>;

/** Runs ops through the Go tool; answers in order. */
export function runGo(ops: readonly Record<string, unknown>[]): Answer[] {
  const r = spawnSync(goTool(), [], { input: JSON.stringify({ ops }), encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`d3dxval failed (${r.status}):\n${r.stderr}`);
  return JSON.parse(r.stdout).answers;
}

/** mulberry32: a small seeded PRNG. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Gen {
  readonly r: () => number;
  constructor(seed: number) {
    this.r = prng(seed);
  }
  int(n: number): number {
    return Math.floor(this.r() * n);
  }
  chance(p: number): boolean {
    return this.r() < p;
  }
  pick<T>(list: readonly T[]): T {
    return list[this.int(list.length)]!;
  }
}
