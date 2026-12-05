// config-edit-text.ts — one config edit applied to a file's text, for the tests that edit text in memory or through
// editConfigFile (moved out of src/config/edit.ts: no production caller; polyforge#286 dev.30 D3).

import { planConfigEdit, type ConfigEdit } from '../src/config/index.ts';

/** applyConfigEdit's text half: one edit applied to a file's text. */
export function editConfigText(text: string, e: ConfigEdit): string {
  return planConfigEdit(e).apply(text);
}
