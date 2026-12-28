import type { DefaultHubIdentity } from '@polyforge/contract';
import type { ConfigFile } from '@polyforge/settings';

export type DefaultHub = { identity?: DefaultHubIdentity };

const cacheMs = 1_000;

/**
 * A loopback host name on the port of PF_STATION_AIHUB_PORT, 8420 when unset: a native host's hostop writes
 * `http://127.0.0.1:<port>`, and pf's unset default names `http://localhost:8420`.
 */
export function isBuiltinServer(server: string): boolean {
  try {
    const url = new URL(server);
    return url.protocol === 'http:' &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]') &&
      Number(url.port) === Number(process.env.PF_STATION_AIHUB_PORT ?? '8420') && url.pathname === '/' &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

export function defaultHubFacts(file: ConfigFile, registryServer?: string): { apiKey?: boolean; server?: string } {
  try {
    const hub = file.runtime().hub.default;
    const server = hub?.server ?? registryServer;
    return { apiKey: Boolean(hub?.api_key), ...(server ? { server } : {}) };
  } catch {
    return registryServer ? { server: registryServer } : {};
  }
}

/**
 * `placeholder`: the built-in address without a key; `foreign`: another address. Undefined when the key is unknown and
 * the address is local.
 */
export function defaultHubIdentity({ apiKey, server }: { apiKey?: boolean; server?: string }):
  DefaultHubIdentity | undefined {
  const local = server === undefined || isBuiltinServer(server);
  if (!local) return 'foreign';
  if (apiKey === true) return 'builtin';
  return apiKey === false ? 'placeholder' : undefined;
}

/**
 * The identity is shared for a second. The station runs no built-in AIHub of its own, so it never knows that one's
 * state.
 */
export function createHostAihub({ file }: { file: ConfigFile }) {
  let identityRead: { at: number; value: Promise<DefaultHubIdentity | undefined> } | undefined;

  function identity(): Promise<DefaultHubIdentity | undefined> {
    if (identityRead && performance.now() - identityRead.at < cacheMs) return identityRead.value;
    const value = Promise.resolve(defaultHubIdentity(defaultHubFacts(file)));
    identityRead = { at: performance.now(), value };
    return value;
  }

  async function defaultHub(): Promise<DefaultHub> {
    const found = await identity();
    return found ? { identity: found } : {};
  }

  return { defaultHub };
}
