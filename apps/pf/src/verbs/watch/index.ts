// @polyforge/pf/verbs/watch — the `pf watch` verb module and its ops
// (polyforge#286 dev.29 C6). The kernel loads it only when `pf watch` runs
// or `pf help watch` asks for its usage; the station side (F1) calls the
// ops directly with its own OpContext.

import { watch } from './verbs_watch.ts';

export { renderTranscript, watchArtifact, watchOnce, watchTranscript, type TranscriptQuery, type WatchOnceInput } from '../../shared/watch.ts';
export { formatOnce, stateLabel } from './render.ts';

export const verbs = { watch };
