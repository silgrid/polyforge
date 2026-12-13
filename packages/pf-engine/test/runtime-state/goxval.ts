// goxval.ts — the Go side of the D1a cross-implementation tests
// (polyforge#286 dev.29 D1a, gate G4): conformance/go/d1astatexval's
// answers to one JSON request each, and the files it wrote, frozen in
// conformance/tables/d1a-runtime-state-vectors.json before the Go pf was
// deleted (frozengo.ts).

import { frozenGo } from '../../../../conformance/frozengo.mts';

const go = frozenGo('d1a-runtime-state-vectors.json');

/** Runs one request through the frozen Go tool and answers its decoded JSON answer. */
export function goRun(req: Record<string, unknown>): Record<string, any> {
  return go(req) as Record<string, any>;
}
