// contractblock.ts — Go: internal/polyforge/driver/contractblock.go (polyforge#286 dev.29 D2b): a capsule whose lane
// snapshot targets a workflow contract version this station does not implement parks blocked with kind `contract`
// — one write naming both versions and the upgrade section — and runs nothing (the start, D2c); a resume parks it
// again (the wake, D2d); the watch face (E) renders the kind.

/** Go: BlockerKindContract — the blocked kind of a capsule whose lane snapshot targets another contract version. */
export const BlockerKindContract = 'contract';

/** Go: contractReasonPrefix — starts the blocked reason of a contract block (contractBlocked recognizes it). */
export const contractReasonPrefix = 'contract: ';

/** Go: ContractRequiredAction — the contract block's required action. */
export const ContractRequiredAction =
  'cancel the work item (`pf cancel <wi>`) and file it again on an installed lane: its lane snapshot cannot run on this daemon, and resuming parks it again';

/** Go: ContractBlocked — whether a blocked reason is a contract block. */
export function contractBlocked(reason: string): boolean {
  void reason;
  throw new Error('unimplemented: contractBlocked');
}

/**
 * Go: snapshotContractMismatch — the contract block's reason when the lane snapshot at bundleDir targets a contract
 * version other than workflow.ContractVersion ("" when it does not).
 */
export async function snapshotContractMismatch(bundleDir: string): Promise<string> {
  void bundleDir;
  throw new Error('unimplemented: snapshotContractMismatch');
}

/**
 * Go: blockOnContract — parks the capsule's workflow blocked with reason in one write of its execution record
 * (a capsule without a record gets one holding only the block): status blocked, the reason, version + 1,
 * updated_at now. `now` overrides the clock (tests).
 */
export async function blockOnContract(execPath: string, wi: string, reason: string, now?: () => Date): Promise<void> {
  void execPath, wi, reason, now;
  throw new Error('unimplemented: blockOnContract');
}
