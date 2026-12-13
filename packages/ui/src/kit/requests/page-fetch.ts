import { client, decode, OPS } from '@polyforge/contract';

const operations = OPS.filter(op => op.face === 'http' && op.path.startsWith('/api/'));

/** Keep streaming bodies, request IDs and login retries in the caller's transport. */
export async function pageFetch(path: string, init: RequestInit = {}, send: (url: string, options: RequestInit) => Promise<Response> = fetch) {
  const method = init.method ?? 'GET';
  const split = path.indexOf('?');
  const resource = split < 0 ? path : path.slice(0, split);
  const query = split < 0 ? undefined : path.slice(split + 1);
  for (const op of operations) {
    if (op.method !== method) continue;
    const params = decode(op, resource);
    if (!params) continue;
    return client(({ method, path, signal }) => send(path, { ...init, method, signal }))(op, {
      params, query, signal: init.signal ?? undefined,
    });
  }
  throw new TypeError(`Unknown page operation: ${method} ${resource}`);
}
