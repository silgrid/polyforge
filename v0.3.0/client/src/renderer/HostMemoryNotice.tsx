import { useEffect } from 'react';
import { onHostNotice } from '../shared/page-stream.ts';
import { toast } from './ui/index.ts';

export const hostMemoryText = '主机内存不足，系统结束了一个进程（可能是正在运行的会话）。可在 设置 → 主机 调高内存上限。';

/**
 * Mount once per window. The host's `{type:'host-memory', oomKills}` frame (an OOM kill in its cgroup,
 * workstation/service/host-memory.ts) shows one toast; a frame with the count already shown shows nothing.
 * Only a window whose event stream is open (a watched session or a terminal) hears it.
 */
export function HostMemoryNotice() {
  useEffect(() => {
    let shown: unknown;
    return onHostNotice(frame => {
      if (frame.type !== 'host-memory' || !Number.isSafeInteger(frame.oomKills) || frame.oomKills === shown) return;
      shown = frame.oomKills;
      toast(hostMemoryText, { tone: 'error', durationMs: 10_000 });
    });
  }, []);
  return null;
}
