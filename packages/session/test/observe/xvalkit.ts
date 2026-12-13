// xvalkit.ts — the D3d cross-implementation kit (polyforge#286 dev.29, gate G4): Go's answers
// (conformance/go/d3dxval, frozen in conformance/tables/d3d-events-vectors.json before the Go pf was deleted;
// frozengo.ts) and a small seeded generator.

import { frozenGo } from '../../../../conformance/frozengo.mts';

export type Answer = Record<string, any>;

const go = frozenGo('d3d-events-vectors.json');

/** Runs ops through the frozen Go tool; answers in order. */
export function runGo(ops: readonly Record<string, unknown>[]): Answer[] {
  return go({ ops }) as Answer[];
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
