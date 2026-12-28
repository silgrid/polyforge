import { createContext } from 'react';

export type FeedbackSeed = {
  wi?: string; profile?: string; step?: string;
  workspace?: string;
  errorCode?: string; errorText?: string;
  summary?: Promise<string | undefined>;
};

export const FeedbackContext = createContext<((seed: FeedbackSeed) => void) | undefined>(undefined);

export function errorCodeIn(text: string): string | undefined {
  return /\b([A-Z][A-Z0-9]{1,15}-\d{3})\b/.exec(text)?.[1];
}
