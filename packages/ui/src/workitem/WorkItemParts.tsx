import { hostJson } from '@polyforge/ui/kit/browser';

export const api = '/api/polyforge';
export const request = (path: string, { body, signal }: { body?: unknown; signal?: AbortSignal } = {}) =>
  hostJson(path, { signal, ...(body !== undefined ? { method: 'POST', body } : {}) });
