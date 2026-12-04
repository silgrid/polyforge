// @polyforge/pf-cli/verbs/file — the `pf file` verb (polyforge#286 dev.29
// C1; Go: internal/polyforge/cli/verbs_aihub.go:24-1004 and render.go's
// work-item faces). The kernel loads `verbs.file` when the verb runs; the
// station (F1) calls the ops directly with its own OpContext, plus the
// pure placement, attrs, lane and analysis-decision helpers of create.

import type { Verb } from '../../kernel/command.ts';
import { fileVerb } from './cli.ts';

export const verbs: Record<string, Verb> = { file: fileVerb };

export { fileUsage, fileVerb } from './cli.ts';
export {
  analysisEnqueue, errorReason, fileAnalysisConfirm, fileAnalysisRedo, fileComment, fileCreate, fileDepAdd, fileDepList, fileDepRm, fileEdit,
  fileShow, openOnBundleRefusal, reasonErr,
  type AnalysisEnqueueResult, type FileAnalysisRedoResult, type FileCommentInput, type FileCreateInput, type FileDepEdge, type FileEditInput,
  type FileShowInput, type FileShowResult,
} from './ops.ts';
export {
  analysisWanted, attrsFromFlags, carrierAdvisory, checkPlacementProject, inferProjectFromCwd, laneFor, placementError, requiredProjectFlagError,
  requiredProjectFlagErrorIn, runCreate, stationWorkflowsDir, unboundProjectRequired,
} from './create.ts';
export {
  DepsView, displayName, leaseKeysText, leaseProjectionLine, renderComment, renderDeps, renderWIDetail, waitingSplit, waitingText, type DepEdge,
} from './render.ts';
