import { useEffect } from 'react';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { toast } from '@polyforge/ui/kit/components';

/** A host-wide notice frame from the page's event stream (the page's stream, kit/browser page-stream.ts), injected by the composition. */
export type HostNoticeListener = (frame: Record<string, unknown>) => void;

/**
 * Mount once per window. The host's `{type:'host-memory', oomKills}` frame (an OOM kill in its cgroup,
 * packages/memory/src/host-memory.ts) shows one toast; a frame with the count already shown shows nothing.
 * Only a window whose event stream is open (a watched session or a terminal) hears it, through the subscription the
 * composition passes (the page's stream is the shell's, kit/browser page-stream.ts onHostNotice).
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
