// fakesink.ts — the Go pendingwrites test's fakeSink, in TS (polyforge#286
// dev.29 D3a): it records every write, files once per key (the hub's
// idempotency: a filed key answers its first reference) and fails the call
// named failOn. conformance/go/d3axval carried the same sink (its answers are
// frozen in conformance/tables/d3a-pendingwrites-vectors.json), so the two
// sides' call strings compare byte for byte.

import { go, marshal } from '@polyforge/pf-core/contract';
import type { Op } from '@polyforge/pf-engine/stepcall';
import type { Sink } from '@polyforge/pf-engine/pendingwrites';

export class FakeSink implements Sink {
  calls: string[] = [];
  filed: Map<string, string>;
  failOn = '';
  constructor(filed: Map<string, string> = new Map(), failOn = '') {
    this.filed = filed;
    this.failOn = failOn;
  }
  async file(_signal: AbortSignal | null, op: Op): Promise<string> {
    const key = op.key ?? '';
    this.calls.push('file:' + key);
    if (this.failOn === 'file:' + key) throw new Error('hub down');
    const had = this.filed.get(key);
    if (had !== undefined) return had;
    const ref = `proj#${10 + this.filed.size}`;
    this.filed.set(key, ref);
    return ref;
  }
  async attrs(_signal: AbortSignal | null, op: Op): Promise<void> {
    const conds = marshal(go.map(go.any), op.if ?? null);
    let call = 'attrs:' + (op.target ?? '') + ':' + (op.name ?? '') + ':' + (op.value?.text ?? '') + ':if' + conds;
    const om = op.owner_message;
    if (om) call += ':' + (om.by ?? '') + '@' + (om.at ?? '') + ':' + (om.words ?? '');
    this.calls.push(call);
    if (this.failOn === 'attrs:' + (op.target ?? '')) throw new Error('fence refused');
  }
}
