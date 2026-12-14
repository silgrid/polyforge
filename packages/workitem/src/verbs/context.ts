import type { AihubClient } from '@polyforge/hub';
import type { Op as OpOf, WorkContext as WorkContextOf } from '@polyforge/contract/host';

/** What this package's ops run against: the shared cross-verb WorkContext (contract), specialized with the routed
 * Cell's AIHub client. */
export type WorkContext = WorkContextOf<AihubClient>;
export type Op<I, R> = OpOf<I, R, AihubClient>;
