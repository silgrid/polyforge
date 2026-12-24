// The feedback dialog's entry, apart from its fetches: ui/ErrorDetail and the step cards import only this.
import { createContext } from 'react';

/** Where a 「反馈」 was pressed: what the entry knows, gathered into the draft. */
export type FeedbackSeed = {
  /** a work item (with its AIHub) the report is about; its step when a step's card was pressed */
  wi?: string; profile?: string; step?: string;
  /** the registered workspace a session runs in: the code changes are read there */
  workspace?: string;
  /** an error card's code and words */
  errorCode?: string; errorText?: string;
  /** a session's recent conversation, offered unticked */
  chat?: () => string;
  /** what happened, when it was typed where the report was asked for */
  summary?: string;
};

/** Opens the feedback dialog; undefined where no dialog is mounted (a spec of a lone component). */
export const FeedbackContext = createContext<((seed: FeedbackSeed) => void) | undefined>(undefined);

/** An error code in an error card's words (CORE-422, DAEMON-410), for the report's signature. */
export function errorCodeIn(text: string): string | undefined {
  return /\b([A-Z][A-Z0-9]{1,15}-\d{3})\b/.exec(text)?.[1];
}
