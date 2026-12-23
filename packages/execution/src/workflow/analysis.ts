import { analysisUnconfirmed, hasAnalysis, type ContentFacts } from '../../../contract/index.ts';
import { hasAcceptance } from '@polyforge/contract/host';

/** ContentFactsOf: the three content checks in the work-item summary's wire shape. */
export function contentFactsOf(content: string): ContentFacts {
  return { acceptance: hasAcceptance(content), analysis: hasAnalysis(content), analysis_unconfirmed: analysisUnconfirmed(content) };
}
