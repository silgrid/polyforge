import { createContext, useContext, useEffect, useId } from 'react';

export const unsentKinds = ['团队消息', '工单的答复', '评论'] as const;
export type UnsentKind = typeof unsentKinds[number];

export const UnsentDraftContext = createContext<((box: string, kind?: UnsentKind) => void) | undefined>(undefined);

export function useUnsentDraft(kind: UnsentKind, unsent: boolean) {
  const box = useId();
  const report = useContext(UnsentDraftContext);
  useEffect(() => {
    if (!unsent) return;
    report?.(box, kind);
    return () => report?.(box);
  }, [box, kind, unsent, report]);
}
