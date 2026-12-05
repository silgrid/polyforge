// hub-key.ts — the default Cell's binding to the built-in AIHub, the one pf library call stage 1 makes
// (polyforge#286 dev.29, O-a; launcher/hub.mjs bindHubKey). bundle/build-station.mjs bundles it alone into
// station/hub-key.mjs, which the launcher imports from its own release. It does what the dev.28 launcher asked of
// three pf commands, through the same library functions: `pf config set server <hub>` and `pf config set user_id
// <owner>` (the default Cell's file through the locked config writer, then the Host's reload), then `pf cell
// rotate-key default` with the key (C4's cellRotateKey: verified by the Host against the hub's identity, written,
// applied). `pf cell` has no CLI verb any more; the key never leaves this process (no argv, no error, no result).
//
// probeHubKey (polyforge#286 dev.31, OD-AR D-9): the launcher's 401 probe — `pf whoami` of the default Cell through the
// same socket, the station's /aihub proxy adding the Cell's own key. It holds no key and opens no entry point: a step
// agent never reaches it (the launcher's own process calls it; a step holds no station Host-face access to the Cell's
// key either way).

import { cellRotateKey, configReload, type RotateKeyResult } from '@polyforge/pf-cli/verbs/config';
import { newProxyClient, proxyBase, udsHubTransport, udsTransport } from '@polyforge/pf-cli/transport';
import { AihubClient } from '@polyforge/pf-core/aihub';
import { PfError } from '@polyforge/pf-core/errors';
import type { OpContext } from '@polyforge/pf-cli/kernel';
import { ConfigLines, configSetValue, editConfigFile, parseConfigKey } from '@polyforge/pf-core/config';

export interface HubKeyInput {
  /** the Host file (cli.toml, the default Cell's): the launcher's location.config */
  config: string;
  /** the station's pf socket (the Host face: no Cell stamp) */
  socket: string;
  /** the environment pf runs with (launcher pfEnv): its XDG_CONFIG_HOME/HOME name the Cell files' directory */
  env: Readonly<Record<string, string | undefined>>;
  /** the built-in AIHub's URL (pf's default server) */
  server: string;
  /** the hub's administrator, as `pf aihub init` issued it */
  userId: string;
  /** the key `pf aihub init` issued into <aihub>/.issue/key */
  apiKey: string;
  signal?: AbortSignal;
}

/** `pf config set <key> <value>` of one flat key of the default Cell: the locked write, then the Host's reload. */
async function setFlat(input: HubKeyInput, engine: OpContext['engine'], name: string, value: string): Promise<void> {
  const key = parseConfigKey(name);
  const { value: tomlValue } = configSetValue(key, [value]);
  await editConfigFile(input.config, text => {
    const lines = new ConfigLines(text);
    lines.setFlat(key.name, tomlValue);
    return lines.toString();
  });
  await configReload(engine);
}

/** Binds the default Cell to the built-in AIHub; the answer is `pf --json cell rotate-key default`'s. Throws as pf failed. */
export async function bindHubKey(input: HubKeyInput): Promise<RotateKeyResult> {
  const engine = udsTransport({ socket: input.socket });
  await setFlat(input, engine, 'server', input.server);
  await setFlat(input, engine, 'user_id', input.userId);
  const ctx: OpContext = {
    hub: newProxyClient(input.socket, ''), engine, profile: '', identity: { user: input.userId, step: '', task: '' },
    env: input.env, cwd: '/', now: () => new Date(), signal: input.signal,
  };
  return cellRotateKey(ctx, { profile: 'default', apiKey: input.apiKey });
}

/** How long the probe waits for the station's answer. */
const probeTimeoutMs = 15_000;

/**
 * Whether the hub accepts the default Cell's key: GET /api/v1/me through the station's /aihub proxy stamped with the
 * default Cell (the proxy adds that Cell's key). `ok` it answered; `rejected` a typed *-401 refusal (the code AIHub or
 * the proxy set — never one made up from a bare HTTP status, never read from free text); `unknown` anything else (no
 * station, another refusal, a timeout).
 */
export async function probeHubKey(input: { socket: string }): Promise<'ok' | 'rejected' | 'unknown'> {
  const hub = new AihubClient(proxyBase, '', { header: { 'X-PF-Profile': 'default' }, timeoutMs: probeTimeoutMs,
    transport: udsHubTransport({ socket: input.socket }) });
  try {
    await hub.me();
    return 'ok';
  } catch (error) {
    return error instanceof PfError && /^[A-Z]+-401$/.test(error.code) && !error.code.startsWith('HTTP-') ? 'rejected' : 'unknown';
  }
}
