// stepheavy.ts — `pf step heavy`'s station side: the heavy.enter / heavy.wait / heavy.renew / heavy.release verbs of
// POST /step/call over the Cell's HeavyLeases. The dispatch is the one the caller's step token names, never anything
// the request says; a lease answers only its own dispatch.
//
// Reach: step agents only (a step token; the route refuses the user face) — the one way a step's command asks the
// Host's heavy-run queue. The answer carries the lease id and the queue state, nothing else.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../capsule/index.ts';
import { type GoRawJSON } from '../../../kernel/src/index.ts';
import { ERROR_CODES, decode, go, marshal, type GoType } from '../../../contract/index.ts';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { HeavyLeaseGone, type HeavyAnswer, type HeavyDispatch } from '../resources/index.ts';
import { answerError, answerJSON } from '../../../../apps/station/src/routes/index.ts';
import { decodeArgs } from './args.ts';
import type { StepCall } from './stepcall.ts';

/** The longest a heavy.wait holds its call: well under the CLI's transport timeout. */
export const HeavyWaitMaxMs = 20_000;

const HeavyArgs: GoType<{ lease?: string; key?: string; outer?: string; wait_ms?: number | bigint }> = go.struct('', () => [
  go.field('lease', go.string),
  go.field('key', go.string),
  go.field('outer', go.string),
  go.field('wait_ms', go.int),
]);

const HeavyAnswerT: GoType<HeavyAnswer> = go.struct('daemon.heavyAnswer', () => [
  go.field('lease', go.string),
  go.field('granted', go.bool),
  go.field('reentrant', go.bool),
  go.field('position', go.int),
  go.field('reason', go.string),
]);

/** The work item's priority (its work-item.json; "" = normal or unreadable), the queue's first ordering key. */
async function priorityOf(capsuleDir: string): Promise<string> {
  try {
    return decode(capsule.WorkItemDoc, await readFile(join(capsuleDir, capsule.WorkItemJSON), 'utf8'))?.priority ?? '';
  } catch {
    return '';
  }
}

/** heavyVerb serves heavy.<sub>. */
export async function heavyVerb(sc: StepCall, sub: string, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const leases = sc.cell.heavy ?? null;
  if (leases === null) return answerError(ERROR_CODES.ErrDaemonInternal, 'heavy: this station has no heavy-run queue bound');
  const a = decodeArgs(HeavyArgs, raw);
  const d: HeavyDispatch = { wi: sc.j.wi, step: sc.j.step, spawn: sc.j.attempt };
  const lease = (a.lease ?? '').trim();
  const answer = (v: HeavyAnswer) => answerJSON(200, marshal(HeavyAnswerT, v));
  try {
    switch (sub) {
      case 'enter': {
        const key = (a.key ?? '').trim();
        if (key === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'heavy enter: the command key is required');
        return answer(leases.enter(d, key, await priorityOf(sc.j.capsuleDir), (a.outer ?? '').trim()));
      }
      case 'wait': {
        if (lease === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'heavy wait: --lease is required');
        const ms = Math.min(Math.max(Number(a.wait_ms ?? 0), 0), HeavyWaitMaxMs);
        return answer(await leases.wait(d, lease, ms, sc.signal));
      }
      case 'renew':
        if (lease === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'heavy renew: --lease is required');
        return answer(leases.renew(d, lease));
      case 'release':
        if (lease !== '') leases.release(d, lease);
        return answerJSON(200, marshal(go.any, { lease, released: true }));
    }
  } catch (e) {
    if (e instanceof HeavyLeaseGone) return answerError(ERROR_CODES.ErrDaemonGone, 'heavy ' + sub + ': ' + e.message);
    throw e;
  }
  return answerError(ERROR_CODES.ErrDaemonBadInput, `no pf step verb heavy.${sub} (the heavy verbs: heavy.enter, heavy.wait, heavy.renew, heavy.release)`);
}
