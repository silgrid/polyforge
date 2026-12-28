import { useEffect } from 'react';
import { HOST_OOM } from '@polyforge/ui/kit/state';
import { toast } from '@polyforge/ui/kit/components';

export type HostNoticeListener = (frame: Record<string, unknown>) => void;

export function HostMemoryNotice({ onHostNotice }: { onHostNotice: (listener: HostNoticeListener) => () => void }) {
  useEffect(() => {
    let shown: unknown;
    return onHostNotice(frame => {
      if (frame.type !== 'host-memory' || !Number.isSafeInteger(frame.oomKills) || frame.oomKills === shown) return;
      shown = frame.oomKills;
      toast(HOST_OOM, { tone: 'error', durationMs: 10_000 });
    });
  }, []);
  return null;
}
