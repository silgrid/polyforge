// A preset is a name for a point, never what is stored: a session keeps the point itself, so a change to a preset never
// silently changes a saved session. The presets are the same on every harness; what one can enforce is for the
// capability matrix to say.

import type { Access, Action, PresetId } from './types.ts';

const none: readonly Action[] = Object.freeze([]);
const point = (access: Access): Access => Object.freeze(access);

/** The factory default. */
export const allowAll: Access = point({ autonomy: 'full', files: 'any', network: 'open', confirm: none, deny: none });

export const presets: Readonly<Record<PresetId, Access>> = Object.freeze({
  'allow-all': allowAll,
  // 按需确认
  ask: point({ autonomy: 'ask', files: 'any', network: 'open', confirm: none, deny: none }),
  // 防误操作
  guard: point({ autonomy: 'full', files: 'workspace', network: 'open', confirm: Object.freeze<Action[]>(['push', 'destructive']), deny: none }),
});

/** In menu order. */
export const presetIds: readonly PresetId[] = Object.freeze(['allow-all', 'ask', 'guard']);
