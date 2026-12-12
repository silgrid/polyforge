// config-edit-text.ts — one config edit applied to a file's text, for the tests that edit text in memory or through
// editConfigFile (moved out of src/config/edit.ts: no production caller; polyforge#286 dev.30 D3).

import { configEdit, parseConfigKey, type ConfigKey } from '../src/config/index.ts';

/** One `pf config set|unset` of a cli.toml key, as a pure text edit. */
export interface ConfigEdit {
  op: 'set' | 'unset';
  /** The key argument as given (`server`, `[daemon] step_timeout`, `[workspace."/w"]`, `memory_policy.default.record`, …). */
  key: string;
  /** set: the one value argument (none for api_key). */
  value?: string;
  /** set api_key: the key read from stdin. */
  apiKey?: string;
  /** memory_policy keys: the resolved workspace path whose entry is written. */
  workspace?: string;
}

/** The parsed key plus the function that applies the edit to a file's text. */
export function planConfigEdit(e: ConfigEdit): { key: ConfigKey; apply: (text: string) => string } {
  const k = parseConfigKey(e.key);
  if (k.kind === 'policy' && (e.workspace === undefined || e.workspace === '')) {
    throw new Error(`config ${e.op} ${k.raw}: --workspace <path> or --cwd <dir> is required (a memory_policy entry belongs to one mapped workspace path)`);
  }
  return { key: k, apply: configEdit(k, e.op === 'set', e.value === undefined ? [] : [e.value], e.apiKey, e.workspace ?? '') };
}

/** applyConfigEdit's text half: one edit applied to a file's text. */
export function editConfigText(text: string, e: ConfigEdit): string {
  return planConfigEdit(e).apply(text);
}
