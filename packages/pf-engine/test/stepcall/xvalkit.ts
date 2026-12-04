// xvalkit.ts — the D3a cross-implementation kit (polyforge#286 dev.29): it
// builds conformance/go/d3axval with GOWORK=off (once per test process),
// runs a request through it, and generates the seeded fixtures both sides
// read and write. Byte answers come back base64 (lossless), int64s as
// decimal strings, Go strings that may carry invalid UTF-8 strconv.Quote'd.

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

/** Builds d3axval (GOWORK=off) into a temp dir, once per process. */
export function goTool(): string {
  if (bin) return bin;
  binDir = mkdtempSync(join(tmpdir(), 'd3a-xval-bin-'));
  const out = join(binDir, 'd3axval');
  const r = spawnSync('go', ['build', '-o', out, './conformance/go/d3axval'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, GOWORK: 'off' },
  });
  if (r.status !== 0) throw new Error(`go build d3axval failed:\n${r.stderr}`);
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
  if (r.status !== 0) throw new Error(`d3axval failed (${r.status}):\n${r.stderr}`);
  return JSON.parse(r.stdout).answers;
}

/** Base64 → bytes. */
export function unb64(s: string): Buffer {
  return Buffer.from(s, 'base64');
}

/** Bytes → base64. */
export function b64(b: Uint8Array | string): string {
  return Buffer.from(b).toString('base64');
}

// ---- seeded generation ------------------------------------------------------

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

/**
 * Marker strings a generated JSON text carries inside a string literal and
 * bytes() turns into raw bytes: invalid UTF-8 a Go string may hold.
 */
export const INVALID = { ff: '@@FF@@', surrogate: '@@ED@@', trunc: '@@E4@@' } as const;

/** The text's UTF-8 bytes with the INVALID markers replaced by their raw bytes. */
export function bytes(text: string): Buffer {
  let b = Buffer.from(text, 'utf8');
  const swap: [string, number[]][] = [
    [INVALID.ff, [0xff]],
    [INVALID.surrogate, [0xed, 0xa0, 0x80]],
    [INVALID.trunc, [0xe4, 0xb8]],
  ];
  for (const [m, raw] of swap) {
    const mb = Buffer.from(m);
    for (;;) {
      const i = b.indexOf(mb);
      if (i < 0) break;
      b = Buffer.concat([b.subarray(0, i), Buffer.from(raw), b.subarray(i + mb.length)]);
    }
  }
  return b;
}

/** Strings worth a round trip: HTML, separators, CJK, astral, controls, quotes, invalid bytes. */
export const STRINGS: readonly string[] = [
  '',
  'build',
  'review',
  'close',
  'x<y>&z',
  'line\nbreak\r\n',
  'tab\tq"uote\\',
  ' sep ',
  '中文 · 交接',
  '😀 emoji 𝄞',
  '\u0001ctl\u007f',
  ' spaced ',
  'key:K1',
  'key:K2',
  'wi_x',
  `bad${INVALID.ff}byte`,
  `sur${INVALID.surrogate}rogate`,
  `cut${INVALID.trunc}`,
  '� already',
];

/** JSON number literals Go and TS must agree on (as float64 inside an interface{}). */
export const NUMBERS: readonly string[] = ['0', '-0', '1', '1.5', '1e21', '1E+2', '0.000001', '1e-7', '12345678901234567890', '-3.25', '9007199254740993', '1e-400'];

/** A JSON string literal of s (markers survive JSON.stringify: they are plain ASCII). */
export function js(s: string): string {
  return JSON.stringify(s);
}
