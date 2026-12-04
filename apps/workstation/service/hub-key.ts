// hub-key.ts — the default Cell's binding to the built-in AIHub, the one pf library call stage 1 makes
// (polyforge#286 dev.29, O-a; launcher/hub.mjs bindHubKey). bundle/build-station.mjs bundles it alone into
// station/hub-key.mjs, which the launcher imports from its own release. It does what the dev.28 launcher asked of
// three pf commands, through the same library functions: `pf config set server <hub>` and `pf config set user_id
// <owner>` (the default Cell's file through the locked config writer, then the Host's reload), then `pf cell
// rotate-key default` with the key (C4's cellRotateKey: verified by the Host against the hub's identity, written,
// applied). `pf cell` has no CLI verb any more; the key never leaves this process (no argv, no error, no result).

import { cellRotateKey, configReload, type RotateKeyResult } from '@polyforge/pf-cli/verbs/config';
import { newProxyClient, udsTransport } from '@polyforge/pf-cli/transport';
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
