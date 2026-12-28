import type { AihubClient } from '@polyforge/hub';
import type { Op as OpOf, WorkContext as WorkContextOf } from '@polyforge/contract/host';

export type WorkContext = WorkContextOf<AihubClient>;
export type Op<I, R> = OpOf<I, R, AihubClient>;
