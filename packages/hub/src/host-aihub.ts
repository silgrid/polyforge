import type { AihubState, DefaultHubIdentity } from '@polyforge/contract';
import type { ConfigFile } from '@polyforge/settings';

// The host's built-in AIHub as the station sees it: [hub.default] (a native hostop writes the loopback server it
// chose, http://127.0.0.1:<port>). The default Cell's identity (defaultHubIdentity) is shared by settings-service.ts,
// projects.ts and workspaces.ts: `builtin` when the default Cell names the built-in address and has a key,
// `placeholder` when it names the built-in address and has no key, `foreign` when it names another address.

/** The default Cell as projects.ts and workspaces.ts see it: its identity and, for the built-in AIHub, its state. */
export type DefaultHub = { identity?: DefaultHubIdentity; state: AihubState | 'unknown' | 'unsupported' };

const cacheMs = 1_000;

/** Whether a Cell server is the built-in AIHub's address: a loopback host name on the port the host's launcher named
 * (PF_STATION_AIHUB_PORT, 8420 when unset). A native host's hostop writes `http://127.0.0.1:<port>`; pf's unset default
 * names `http://localhost:8420`, which the unset port keeps matching. */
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
 * The default Cell's identity from its address and whether it has a key: `builtin` for the built-in address with a
 * key, `placeholder` for the built-in address without one, `foreign` for another address, and undefined when the
 * key is unknown and the address is local.
 */
export function defaultHubIdentity({ apiKey, server }: { apiKey?: boolean; server?: string }):
  DefaultHubIdentity | undefined {
  const local = server === undefined || isBuiltinServer(server);
  if (!local) return 'foreign';
  if (apiKey === true) return 'builtin';
  return apiKey === false ? 'placeholder' : undefined;
}

/**
 * The default Cell for the project and workspace routes: its identity from pf, shared for a second. The station runs
 * no built-in AIHub of its own, so its state is never known here (`unsupported`).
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
    return { ...(found ? { identity: found } : {}), state: 'unsupported' };
  }

  return { defaultHub };
}
