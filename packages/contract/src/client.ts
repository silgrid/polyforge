import type { Operation } from './op.ts';

export type CallInput = {
  params?: Readonly<Record<string, string>>;
  query?: string | URLSearchParams;
  body?: unknown;
  signal?: AbortSignal;
};
export type CallRequest = Pick<CallInput, 'body' | 'signal'> & Pick<Operation, 'face' | 'method' | 'path'>;

export function client<T>(transport: (request: CallRequest) => Promise<T>, segment: (value: string) => string = encodeURIComponent) {
  return (operation: Operation, { params, query, body, signal }: CallInput = {}): Promise<T> => {
    const path = operation.path.replace(/\{(\w+)(\.\.\.)?\}/g, (_, key: string, rest: string) => {
      const value = params?.[key];
      if (value === undefined) throw new TypeError(`Missing ${key}`);
      return rest ? value.split('/').map(segment).join('/') : segment(value);
    });
    const search = query?.toString();
    return transport({ face: operation.face, method: operation.method, path: search ? `${path}?${search}` : path, body, signal });
  };
}
