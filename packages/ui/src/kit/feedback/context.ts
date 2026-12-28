// Apart from the dialog's fetches: ui/ErrorDetail and the step cards import only this.
import { createContext } from 'react';

export type FeedbackSeed = {
  /** `profile`: the work item's AIHub; `step`: when a step's card was pressed */
  wi?: string; profile?: string; step?: string;
  /** the registered workspace a session runs in: the code changes are read there */
  workspace?: string;
  /** from an error card */
  errorCode?: string; errorText?: string;
  /** a session's words to fill in, '' when it found no problem, undefined when no summary came */
  summary?: Promise<string | undefined>;
};

/** Undefined where no dialog is mounted (a spec of a lone component). */
export const FeedbackContext = createContext<((seed: FeedbackSeed) => void) | undefined>(undefined);

/** E.g. CORE-422, DAEMON-410; for the report's signature. */
export function errorCodeIn(text: string): string | undefined {
  return /\b([A-Z][A-Z0-9]{1,15}-\d{3})\b/.exec(text)?.[1];
}
