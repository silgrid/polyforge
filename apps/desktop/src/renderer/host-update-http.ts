import { client, pageHostUpdate } from '@polyforge/contract';
import type { HostUpdateCandidate, HostUpdateProgress } from '@polyforge/contract';
import { hostJson, sceneRequest } from '@polyforge/ui/kit/browser';
import type { NativeRemoteBridge } from '../shared/native-remote-bridge.ts';

const call = client(sceneRequest);

/** The card asks one thing at a time: a request lost without a word must end, or it would never ask again. */
const timeoutMs = 30_000;
const timed = () => ({ signal: AbortSignal.timeout(timeoutMs) });

/** The update card's three actions against the page's own host; the Mac's own host answers them through the app instead. */
export const hostUpdateHttp: Pick<NativeRemoteBridge, 'update'> = {
  async update(action) {
    if (action === 'poll') return { ok: true, progress: await call(pageHostUpdate.progress, timed()) as HostUpdateProgress | null };
    if (action === 'start') {
      await hostJson(pageHostUpdate.start.path, { method: 'POST', timeoutMs });
      return { ok: true };
    }
    const found = await call(pageHostUpdate.candidate, timed()) as HostUpdateCandidate | null;
    return { ok: true, prepared: found && { version: found.version, source: { type: 'channel', channel: found.channel } } };
  },
};
