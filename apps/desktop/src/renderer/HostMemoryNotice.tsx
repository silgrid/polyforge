import { useEffect } from 'react';
import { onHostNotice } from '../shared/page-stream.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { toast } from '@polyforge/ui/kit/components';

/**
 * Mount once per window. The host's `{type:'host-memory', oomKills}` frame (an OOM kill in its cgroup,
 * packages/memory/src/host-memory.ts) shows one toast; a frame with the count already shown shows nothing.
 * Only a window whose event stream is open (a watched session or a terminal) hears it.
 */
export function HostMemoryNotice() {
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
