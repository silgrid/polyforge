// schedule-order.ts — what the built-in pull-ready schedule judges before a host claims a ready work item: the ready
// order (the one the AIHub's ready queue answers too: conformance/tables/ready-order.json), whether AIHub holds it,
// whose host claims first, and whether this host carries the capabilities the work item needs. Pure: the station supplies the clock, its
// operator and the capabilities its checks found.

/** One row's order keys. */
export interface OrderKeys {
  waitedBy: number;
  priority: string;
  createdAt: string;
}

const priorityRank: Readonly<Record<string, number>> = { urgent: 0, high: 1, normal: 2, low: 3 };

/** readyLess: the ready order — more work items waiting on it first, then priority, then age. */
export function readyLess(a: OrderKeys, b: OrderKeys): boolean {
  if (a.waitedBy !== b.waitedBy) return a.waitedBy > b.waitedBy;
  const ra = priorityRank[a.priority] ?? 2;
  const rb = priorityRank[b.priority] ?? 2;
  if (ra !== rb) return ra < rb;
  return a.createdAt < b.createdAt;
}

/** readyOrder: rows sorted by the ready order (stable). */
export function readyOrder<T>(rows: readonly T[], keys: (r: T) => OrderKeys): T[] {
  return rows
    .map((r, i) => ({ r, i, k: keys(r) }))
    .sort((x, y) => (readyLess(x.k, y.k) ? -1 : readyLess(y.k, x.k) ? 1 : x.i - y.i))
    .map((x) => x.r);
}

/** What a claim judgement reads. */
export interface ClaimFacts {
  /** why AIHub would refuse the claim now (the ready row's held_by; '' = nothing holds it) */
  heldBy: string;
  /** this host's operator (its AIHub user id; '' unknown: no head start is kept — the host claims as any host) */
  operator: string;
  reporter: string;
  /** the user whose host claims first ('' = the reporter's) */
  claimFor: string;
  /** when this host first saw the work item ready, and now (ms) */
  firstSeenMs: number;
  nowMs: number;
  /** how long another host leaves it to the claimant's */
  graceMs: number;
  /** the users operating a host that is up (a fresh heartbeat); null: unknown. A claimant with no host up gets no head start. */
  operatorsUp: ReadonlySet<string> | null;
  /** the capabilities the work item needs */
  required: readonly string[];
  /** the capability ids the project's repositories declare, and those this host's checks found (null: not judged yet) */
  declared: ReadonlySet<string>;
  have: ReadonlySet<string> | null;
}

/** The judgement: claim now, or wait/skip with why. */
export interface ClaimJudgement {
  claim: boolean;
  reason: string;
}

/** claimJudgement: AIHub's hold first, then capabilities (a host without them never claims), then the claimant's head start. */
export function claimJudgement(f: ClaimFacts): ClaimJudgement {
  if (f.heldBy !== '') return { claim: false, reason: f.heldBy };
  for (const c of f.required) {
    if (!f.declared.has(c)) return { claim: false, reason: `it needs the capability ${JSON.stringify(c)}, which no repository of the project declares` };
  }
  if (f.required.length > 0) {
    if (f.have === null) return { claim: false, reason: 'this host has not checked its capabilities yet' };
    const missing = f.required.filter((c) => !f.have!.has(c));
    if (missing.length > 0) return { claim: false, reason: `this host lacks the capabilities ${missing.join(', ')}` };
  }
  const claimant = f.claimFor !== '' ? f.claimFor : f.reporter;
  if (claimant === '' || f.operator === '' || claimant === f.operator) return { claim: true, reason: '' };
  if (f.operatorsUp === null || !f.operatorsUp.has(claimant)) return { claim: true, reason: '' };
  const left = f.firstSeenMs + f.graceMs - f.nowMs;
  if (left > 0) return { claim: false, reason: `left to ${f.claimFor !== '' ? 'the assigned user' : 'its reporter'}'s host for ${Math.ceil(left / 1000)}s more` };
  return { claim: true, reason: '' };
}

/** The capability declaration of a repository: `.polyforge/capabilities.json`, format pf-capabilities/1. */
export const CapabilitiesFile = '.polyforge/capabilities.json';
export const CapabilitiesFormat = 'pf-capabilities/1';

export interface Capability {
  id: string;
  label: string;
  /** one line, run under /bin/sh in the repository's clone: exit 0 = this host has it */
  check: string;
}

const capabilityId = /^[a-z][a-z0-9-]{0,39}$/;

/** parseCapabilities: the declaration's capabilities, or a thrown Error naming the defect. */
export function parseCapabilities(text: string): Capability[] {
  const doc = JSON.parse(text) as { format?: unknown; capabilities?: unknown };
  if (doc === null || typeof doc !== 'object' || doc.format !== CapabilitiesFormat) throw new Error(`format is not ${CapabilitiesFormat}`);
  const keys = Object.keys(doc).filter((k) => k !== 'format' && k !== 'capabilities');
  if (keys.length > 0) throw new Error(`unknown key ${JSON.stringify(keys[0])}`);
  if (!Array.isArray(doc.capabilities)) throw new Error('capabilities is not a list');
  const seen = new Set<string>();
  return doc.capabilities.map((c, i) => {
    const o = c as Record<string, unknown>;
    if (o === null || typeof o !== 'object' || Object.keys(o).some((k) => !['id', 'label', 'check'].includes(k))) throw new Error(`capabilities[${i}]: want {id, label, check}`);
    if (typeof o.id !== 'string' || !capabilityId.test(o.id)) throw new Error(`capabilities[${i}].id: want ^[a-z][a-z0-9-]{0,39}$`);
    if (seen.has(o.id)) throw new Error(`capabilities[${i}].id ${o.id} appears twice`);
    seen.add(o.id);
    if (typeof o.check !== 'string' || o.check.trim() === '' || o.check.includes('\n')) throw new Error(`capabilities[${i}].check: want one non-empty line`);
    return { id: o.id, label: typeof o.label === 'string' ? o.label : o.id, check: o.check };
  });
}
