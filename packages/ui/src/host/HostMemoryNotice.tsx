import { useEffect } from 'react';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { toast } from '@polyforge/ui/kit/components';

export type HostNoticeListener = (frame: Record<string, unknown>) => void;

/**
 * Mount once per window. The frame's count is kept, so an OOM kill already shown shows nothing again. Only a window whose
 * event stream is open (a watched session or a terminal) hears it.
 */
export function HostMemoryNotice({ onHostNotice }: { onHostNotice: (listener: HostNoticeListener) => () => void }) {
  useEffect(() => {
    let shown: unknown;
    return onHostNotice(frame => {
      if (frame.type !== 'host-memory' || !Number.isSafeInteger(frame.oomKills) || frame.oomKills === shown) return;
      shown = frame.oomKills;
      toast(WORKSTATION_COPY.resources.oom, { tone: 'error', durationMs: 10_000 });
    });
  }, []);
  return null;
}
