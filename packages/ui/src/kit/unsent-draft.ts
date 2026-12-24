// The text boxes whose words only the page holds, for the app's check before it loads the page again
// (apps/desktop refresh-check.ts).
import { createContext, useContext, useEffect, useId } from 'react';

/** What the box holds, as the owner is asked about it. */
export const unsentKinds = ['团队消息', '工单的答复', '插话'] as const;
export type UnsentKind = typeof unsentKinds[number];

/** Told a box's unsent words, and with no kind that they are gone; undefined where no app asks. */
export const UnsentDraftContext = createContext<((box: string, kind?: UnsentKind) => void) | undefined>(undefined);

/** Reports a box while it is `unsent`: until its words are sent, cleared or gone with the box. */
export function useUnsentDraft(kind: UnsentKind, unsent: boolean) {
  const box = useId();
  const report = useContext(UnsentDraftContext);
  useEffect(() => {
    if (!unsent) return;
    report?.(box, kind);
    return () => report?.(box);
  }, [box, kind, unsent, report]);
}
