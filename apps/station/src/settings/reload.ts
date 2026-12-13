import { jsonOf, type Pf } from '@polyforge/contract/host';
import { object } from '@polyforge/contract';
import { callEngine } from '../../../pf/src/transport/index.ts';

export function post(pf: Pf, cwd: string, profile: string, path: string, body: Record<string, string>, signal?: AbortSignal, secret = body.api_key) {
  return pf.local(path, { cwd, profile }, async cli => {
    const raw = await callEngine(cli.engineFor(profile), 'POST', path, { body });
    return object(jsonOf(raw));
  }, { timeoutMs: 150_000, secret, signal });
}

export async function reload(pf: Pf, cwd: string, profile: string) {
  if (pf.engineDown()) {
    pf.retry?.();
    return;
  }
  return post(pf, cwd, profile, '/config/reload', {});
}
