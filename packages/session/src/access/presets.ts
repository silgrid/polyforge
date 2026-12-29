import type { Access, Action, PresetId } from './types.ts';

const none: readonly Action[] = Object.freeze([]);
const point = (access: Access): Access => Object.freeze(access);

export const allowAll: Access = point({ autonomy: 'full', files: 'any', network: 'open', confirm: none, deny: none });

export const presets: Readonly<Record<PresetId, Access>> = Object.freeze({
  'allow-all': allowAll,
  ask: point({ autonomy: 'ask', files: 'any', network: 'open', confirm: none, deny: none }),
  guard: point({ autonomy: 'full', files: 'workspace', network: 'open', confirm: Object.freeze<Action[]>(['push', 'destructive']), deny: none }),
  look: point({ autonomy: 'full', files: 'read-only', network: 'open', confirm: none, deny: none }),
});

export const presetIds: readonly PresetId[] = Object.freeze(['allow-all', 'ask', 'guard', 'look']);
