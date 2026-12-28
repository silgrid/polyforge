import { hostJson } from '@polyforge/ui/kit/browser';

export const api = '/api/polyforge';
/**
 * A refusal's own text (pf's wording included) is what the owner acts on. A write the workstation marks
 * `outcome: 'refused'` wrote nothing (writeRefused); any other failed write may have taken effect.
 */
export const request = (path: string, { body, signal }: { body?: unknown; signal?: AbortSignal } = {}) =>
  hostJson(path, { signal, ...(body !== undefined ? { method: 'POST', body } : {}) });
