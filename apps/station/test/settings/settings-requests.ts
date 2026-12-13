import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

export const idleAdapter = { available: async () => false, start: async () => assert.fail('no session starts') };

export function settingsRequests(origin: URL, address: AddressInfo | string | null) {
  assert.ok(address && typeof address === 'object');
  origin.port = String(address.port);
  let cookie = '';
  return async (path: string, input?: unknown, options: { method?: string; headers?: Record<string, string> } = {}) => {
    const response = await fetch(new URL(path, origin), {
      method: options.method ?? (input === undefined ? 'GET' : 'POST'),
      headers: { origin: origin.origin, ...(cookie ? { cookie } : {}),
        ...(input === undefined ? {} : { 'content-type': 'application/json' }), ...options.headers },
      body: typeof input === 'string' ? input : JSON.stringify(input),
    });
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return { status: response.status, value: await response.json() as Record<string, any> };
  };
}
