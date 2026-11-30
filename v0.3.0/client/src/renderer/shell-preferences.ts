import type { SettingsPreferences } from './settings/types.ts';

// The workstation keeps these with the rest of the page's UI state (see client-state.ts).
export type ShellPreferences = Required<Pick<SettingsPreferences, 'chatFontSize' | 'chatContentWidth' | 'chatSendKey' | 'paneMinWidth' | 'compact'>>;

// The defaults match the rendering before these preferences existed.
export const defaultPreferences: ShellPreferences = {
  chatFontSize: '14', chatContentWidth: 'tiled', chatSendKey: 'enter', paneMinWidth: '640', compact: false,
};

const choices = {
  chatFontSize: ['14', '16', '18', '20'],
  chatContentWidth: ['narrow', 'moderate', 'tiled'],
  chatSendKey: ['enter', 'modifier'],
  paneMinWidth: ['280', '320', '380', '440', '640'],
} as const;

/** Keeps only known values; anything else falls back to the current value. */
export function mergePreferences(current: ShellPreferences, patch: unknown): ShellPreferences {
  if (!patch || typeof patch !== 'object') return current;
  const values = patch as Record<string, unknown>;
  const next = { ...current };
  for (const [key, allowed] of Object.entries(choices) as [keyof typeof choices, readonly string[]][]) {
    const value = values[key];
    if (typeof value === 'string' && allowed.includes(value)) Object.assign(next, { [key]: value });
  }
  if (typeof values.compact === 'boolean') next.compact = values.compact;
  return next;
}

/** Publishes the display preferences that styles outside the shell read (see session-view.css). */
export function applyDocumentPreferences(preferences: ShellPreferences) {
  const root = document.documentElement;
  root.style.setProperty('--pf-chat-font-size', `${preferences.chatFontSize}px`);
  root.dataset.chatWidth = preferences.chatContentWidth;
}
