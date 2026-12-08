// contractblock.ts — Go: internal/polyforge/driver/contractblock.go (polyforge#286 dev.29 D2b): a capsule whose lane
// snapshot this station cannot run as it stands parks blocked with kind `contract` — one write naming why — and runs
// nothing (the start, D2c); a resume parks it again (the wake, D2d); the watch face (E) renders the kind. The
// snapshot targets a workflow contract version outside the adapter window (the reason names both and the upgrade
// section), or (dev.30 PARKKEY) its only defects are keys this pf does not know — a newer pf claimed the work item
// before a rollback, or an earlier one wrote keys its adapter does not drop.

import { readFile } from 'node:fs/promises';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { Execution } from '@polyforge/pf-core/capsule';
import * as gostd from '@polyforge/pf-core/gostd';
import { decode } from '@polyforge/pf-core/contract';
import { WrappedError } from '@polyforge/pf-core/errors';
import { CodeUnknownKey, ContractVersion, MinContractVersion, UpgradeSection, foreignSnapshot, load } from '@polyforge/pf-core/workflow';
import { StatusBlocked, capsuleIDFor, marshalExecution } from '../state/index.ts';

/** Go: BlockerKindContract — the blocked kind of a capsule whose lane snapshot this station cannot run as it stands. */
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

/** unknownKeysShown bounds the unknown keys a contract block names (the hub note keeps 500 runes of the reason). */
const unknownKeysShown = 3;

/**
 * Go: snapshotContractMismatch — the contract block's reason when the lane snapshot at bundleDir cannot run here as
 * it stands ("" when it can — a snapshot of the adapter window included — or when its defects are not only unknown
 * keys). The reason tells the two directions apart: a newer pf's snapshot (a newer contract, or keys this pf does not
 * know yet) asks to upgrade pf; an earlier pf's (no contract, a retired one, a workflow.md, or keys its adapter does
 * not drop) asks to re-file and names the upgrade section.
 */
export async function snapshotContractMismatch(bundleDir: string): Promise<string> {
  const f = foreignSnapshot(load(bundleDir));
  if (f === null) return '';
  const section = `see docs/upgrade.md, section ${gostd.goQuote(UpgradeSection)}`;
  if (f.code === CodeUnknownKey) {
    const more = f.keys.length - unknownKeysShown;
    const keys = f.keys.slice(0, unknownKeysShown).join(', ') + (more > 0 ? ` and ${more} more` : '');
    if (f.older) {
      return (
        `${contractReasonPrefix}the capsule's lane snapshot (workflow contract ${f.contract}) uses keys this pf (workflow contract ${ContractVersion}) no longer reads and its adapter does not drop: ${keys} (${f.code}) — ` +
        `an earlier pf claimed the work item; it cannot run here: cancel the work item and file it again — ${section}`
      );
    }
    return (
      `${contractReasonPrefix}the capsule's lane snapshot uses keys this pf (workflow contract ${ContractVersion}) does not know: ${keys} (${f.code}) — ` +
      'a newer pf claimed the work item; it cannot run here: upgrade pf, or cancel the work item and file it again'
    );
  }
  if (f.older) {
    return (
      `${contractReasonPrefix}the capsule's lane snapshot targets workflow contract ${f.contract}, which this daemon no longer runs: it implements contract ${ContractVersion} and reads contract ${MinContractVersion} through an adapter (${f.code}) — ` +
      `an earlier pf claimed the work item; it cannot run here: cancel the work item and file it again — ${section}`
    );
  }
  return (
    `${contractReasonPrefix}the capsule's lane snapshot targets workflow contract ${f.contract}, this daemon implements contract ${ContractVersion} (${f.code}) — ` +
    `a newer pf claimed the work item; it cannot run here: upgrade pf, or cancel the work item and file it again — ${section}`
  );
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
  ex.updated_at = gostd.formatRFC3339NanoUTC(BigInt((now ?? (() => new Date()))().getTime()) * 1_000_000n);
  await writeAsync(execPath, Buffer.from(marshalExecution(ex), 'utf8'), 0o644);
}
