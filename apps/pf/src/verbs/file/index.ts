import type { Verb } from '../../kernel/command.ts';
import { fileVerb } from './cli.ts';

export const verbs: Record<string, Verb> = { file: fileVerb };

export { fileUsage, fileVerb } from './cli.ts';
export { type DepsView, renderComment, renderDeps, renderWIDetail, type DepEdge } from './render.ts';
export { checkPlacementProject, placementError, unboundProjectRequired } from '../../shared/placement.ts';
export { displayName, leaseKeysText, leaseProjectionLine, waitingSplit, waitingText } from '../../shared/wi.ts';
