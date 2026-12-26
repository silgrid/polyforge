import { client, pageHostUpdate } from '@polyforge/contract';
import type { HostUpdateCandidate, HostUpdateProgress } from '@polyforge/contract';
import { hostJson, sceneRequest } from '@polyforge/ui/kit/browser';
import type { NativeRemoteBridge } from '../shared/native-remote-bridge.ts';

const call = client(sceneRequest);

/** The update card's three actions against the page's own host; the Mac's own host answers them through the app instead. */
export const hostUpdateHttp: Pick<NativeRemoteBridge, 'update'> = {
  async update(action) {
    if (action === 'poll') return { ok: true, progress: await call(pageHostUpdate.progress) as HostUpdateProgress | null };
    if (action === 'start') {
      await hostJson(pageHostUpdate.start.path, { method: 'POST' });
      return { ok: true };
    }
    const found = await call(pageHostUpdate.candidate) as HostUpdateCandidate | null;
    return { ok: true, prepared: found && { version: found.version, source: { type: 'channel', channel: found.channel } } };
  },
};
