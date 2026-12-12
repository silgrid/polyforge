// presets.ts — the presets (auth-model §1.2). A preset is a name for a point, never what is stored: a session keeps
// the point itself, so a later change to a preset's definition never silently changes a saved session. The presets
// are the same on every harness (Claude's and Pi's 按需确认 are both {ask, any, open}); what a harness can enforce is
// the capability matrix's business.

import type { Access, Action, PresetId } from './types.ts';

const none: readonly Action[] = Object.freeze([]);
const point = (access: Access): Access => Object.freeze(access);

/** The factory default: act directly, write anywhere, web tools on. */
export const allowAll: Access = point({ autonomy: 'full', files: 'any', network: 'open', confirm: none, deny: none });

/** The presets in menu order. */
export const presets: Readonly<Record<PresetId, Access>> = Object.freeze({
  'allow-all': allowAll,
  // 按需确认: every edit and command asked first (Claude's native default mode; Pi through the policy extension)
  ask: point({ autonomy: 'ask', files: 'any', network: 'open', confirm: none, deny: none }),
  // 防误操作: edits inside the workspace only, push and destructive commands asked first
  guard: point({ autonomy: 'full', files: 'workspace', network: 'open', confirm: Object.freeze<Action[]>(['push', 'destructive']), deny: none }),
});

/** The preset ids in menu order. */
export const presetIds: readonly PresetId[] = Object.freeze(['allow-all', 'ask', 'guard']);
