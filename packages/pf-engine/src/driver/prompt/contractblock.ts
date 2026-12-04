// contractblock.ts — Go: internal/polyforge/driver/contractblock.go (polyforge#286 dev.29 D2b): a capsule whose lane
// snapshot targets a workflow contract version this station does not implement parks blocked with kind `contract`
// — one write naming both versions and the upgrade section — and runs nothing (the start, D2c); a resume parks it
// again (the wake, D2d); the watch face (E) renders the kind.

import { readFile } from 'node:fs/promises';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { Execution, formatRFC3339NanoUTC } from '@polyforge/pf-core/capsule';
import { gotext } from '@polyforge/pf-core/config';
import { decode } from '@polyforge/pf-core/contract';
import { WrappedError } from '@polyforge/pf-core/errors';
import { CodeContractMissing, CodeContractVersion, ContractVersion, UpgradeSection, load } from '@polyforge/pf-core/workflow';
import { StatusBlocked, capsuleIDFor, marshalExecution } from '../state/index.ts';

/** Go: BlockerKindContract — the blocked kind of a capsule whose lane snapshot targets another contract version. */
export const BlockerKindContract = 'contract';

/** Go: contractReasonPrefix — starts the blocked reason of a contract block (contractBlocked recognizes it). */
export const contractReasonPrefix = 'contract: ';

/** Go: ContractRequiredAction — the contract block's required action. */
export const ContractRequiredAction =
  'cancel the work item (`pf cancel <wi>`) and file it again on an installed lane: its lane snapshot cannot run on this daemon, and resuming parks it again';

/** Go: ContractBlocked — whether a blocked reason is a contract block. */
export function contractBlocked(reason: string): boolean {
  return reason.startsWith(contractReasonPrefix);
}

/**
 * Go: snapshotContractMismatch — the contract block's reason when the lane snapshot at bundleDir targets a contract
 * version other than workflow.ContractVersion ("" when it does not).
 */
export async function snapshotContractMismatch(bundleDir: string): Promise<string> {
  const { lane, errors } = load(bundleDir);
  for (const e of errors) {
    if (e.code !== CodeContractMissing && e.code !== CodeContractVersion) continue;
    const got = lane !== null ? lane.contract : 0;
    return (
      `${contractReasonPrefix}the capsule's lane snapshot targets workflow contract ${got}, this daemon implements contract ${ContractVersion} (${e.code}); ` +
      `it cannot run here — see docs/upgrade.md, section ${gotext.goQuote(UpgradeSection)}`
    );
  }
  return '';
}

/**
 * Go: blockOnContract — parks the capsule's workflow blocked with reason in one write of its execution record
 * (a capsule without a record gets one holding only the block): status blocked, the reason, version + 1,
 * updated_at now. `now` overrides the clock (tests).
 */
export async function blockOnContract(execPath: string, wi: string, reason: string, now?: () => Date): Promise<void> {
  let ex: Execution = { capsule_id: capsuleIDFor(wi), work_item_id: wi, steps: {} };
  let raw: string | null = null;
  try {
    raw = await readFile(execPath, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (raw !== null) {
    let got: Execution | undefined;
    try {
      got = decode(Execution, raw);
    } catch (e) {
      throw new WrappedError('driver: execution.json unparsable: ', e);
    }
    // json.Unmarshal into the seeded record: the fields the file carries replace the seeds
    ex = { ...ex, ...(got ?? {}) };
  }
  ex.workflow_status = StatusBlocked;
  ex.blocked_reason = reason;
  const v = BigInt(ex.version ?? 0) + 1n;
  ex.version = Number.isSafeInteger(Number(v)) ? Number(v) : v;
  ex.updated_at = formatRFC3339NanoUTC(BigInt((now ?? (() => new Date()))().getTime()) * 1_000_000n);
  await writeAsync(execPath, Buffer.from(marshalExecution(ex), 'utf8'), 0o644);
}
