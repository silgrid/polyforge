import { hasAnalysis, type ContentFacts } from '../../../contract/index.ts';
import { hasAcceptance } from '@polyforge/contract/host';

/** The work-item summary's wire shape. */
export function contentFactsOf(content: string): ContentFacts {
  return { acceptance: hasAcceptance(content), analysis: hasAnalysis(content) };
}
