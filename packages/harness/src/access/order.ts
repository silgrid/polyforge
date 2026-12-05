// order.ts — the "stricter" partial order, meet, validate, the step layering and the unattended projection
// (polyforge#286 dev.31 AUTH-CORE; auth-model §1.3).
//
// Order per key: autonomy ask > edits > full; files read-only > workspace > any; network off > open; enforce
// hard > soft; lists: a superset is stricter, and an action denied is stricter than the same action confirmed.
// Actions compare by name (a `cmd:` glob that happens to equal a class's glob is not that class).

import { canonicalActions } from './normalize.ts';
import type {
  Access, AccessProblem, Action, Autonomy, Degradation, Enforce, Files, Network, StepAccess,
} from './types.ts';

const autonomyRank: Readonly<Record<Autonomy, number>> = { full: 0, edits: 1, ask: 2 };
const filesRank: Readonly<Record<Files, number>> = { any: 0, workspace: 1, 'read-only': 2 };
const networkRank: Readonly<Record<Network, number>> = { open: 0, off: 1 };
const enforceRank: Readonly<Record<Enforce, number>> = { soft: 0, hard: 1 };

const covers = (list: readonly Action[], items: readonly Action[]) => items.every(a => list.includes(a));

/** Whether a is at least as strict as b in every key. */
export function atLeastAsStrict(a: Access, b: Access): boolean {
  return autonomyRank[a.autonomy] >= autonomyRank[b.autonomy] && filesRank[a.files] >= filesRank[b.files] &&
    networkRank[a.network] >= networkRank[b.network] && enforceRank[a.enforce] >= enforceRank[b.enforce] &&
    covers(a.deny, b.deny) && covers([...a.confirm, ...a.deny], b.confirm);
}

/** Whether a is strictly stricter than b: at least as strict, and not the same point. */
export function stricter(a: Access, b: Access): boolean {
  return atLeastAsStrict(a, b) && !atLeastAsStrict(b, a);
}

function stricterOf<T extends string>(rank: Readonly<Record<T, number>>, x: T, y: T): T {
  return rank[x] >= rank[y] ? x : y;
}

/**
 * The least strict point at least as strict as both: each key's stricter value; deny the union; confirm the union
 * less what is denied. The meet of two valid points is valid (a hard side brings its own files and network).
 */
export function meet(a: Access, b: Access): Access {
  const deny = canonicalActions([...a.deny, ...b.deny]);
  return Object.freeze({
    autonomy: stricterOf(autonomyRank, a.autonomy, b.autonomy),
    files: stricterOf(filesRank, a.files, b.files),
    network: stricterOf(networkRank, a.network, b.network),
    confirm: Object.freeze(canonicalActions([...a.confirm, ...b.confirm].filter(x => !deny.includes(x)))),
    deny: Object.freeze(deny),
    enforce: stricterOf(enforceRank, a.enforce, b.enforce),
  });
}

/**
 * What keeps a point from being chosen anywhere (auth-model §1.3 rule 1): hard isolation is the existing restricted
 * profile (no command sandbox on the host), so it needs a limited write scope and the network off.
 */
export function validate(access: Access): AccessProblem[] {
  const problems: AccessProblem[] = [];
  if (access.enforce === 'hard' && access.files === 'any') problems.push('hard-needs-limited-files');
  if (access.enforce === 'hard' && access.network === 'open') problems.push('hard-needs-network-off');
  return problems;
}

/**
 * A step's access from its layers, farthest first (lane defaults, then the step): each key from the nearest layer
 * that declares it; deny is one key (never merged across layers). undefined when no layer declares anything.
 */
export function layerStep(...layers: readonly (StepAccess | undefined)[]): StepAccess | undefined {
  let out: { files?: Files; network?: Network; deny?: readonly Action[] } | undefined;
  for (const layer of layers) {
    if (layer === undefined) continue;
    out ??= {};
    if (layer.files !== undefined) out.files = layer.files;
    if (layer.network !== undefined) out.network = layer.network;
    if (layer.deny !== undefined) out.deny = layer.deny;
  }
  if (out === undefined) return undefined;
  const { files, network, deny } = out;
  return Object.freeze({
    ...(files !== undefined ? { files } : {}), ...(network !== undefined ? { network } : {}), ...(deny !== undefined ? { deny } : {}),
  });
}

/**
 * A session point run unattended (a step, a task): nobody answers a confirmation, so confirm joins deny; autonomy
 * goes (the unattended surface is pre-approved, the rest refused); hard has no step form (phase 2) and is recorded
 * as applied softly.
 */
export function forUnattended(access: Access): { access: StepAccess; degraded: Degradation[] } {
  const degraded: Degradation[] = [];
  if (access.confirm.length > 0) degraded.push({ key: 'confirm', value: access.confirm.join(','), reason: 'unattended-confirm' });
  if (access.enforce === 'hard') degraded.push({ key: 'enforce', value: 'hard', reason: 'step-no-hard' });
  return {
    access: Object.freeze({
      files: access.files, network: access.network, deny: Object.freeze(canonicalActions([...access.deny, ...access.confirm])),
    }),
    degraded,
  };
}
