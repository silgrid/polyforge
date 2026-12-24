import { laneClient } from '@polyforge/contract';
import { readProjectSettings } from '@polyforge/ui/hub';
import { sceneRequest } from '@polyforge/ui/kit/browser';

/** The host's one workflow set. */
export const pageLanes = laneClient(sceneRequest);

export async function availableLanes(signal: AbortSignal) {
  const entries = await laneClient(request => sceneRequest({ ...request, signal })).list();
  signal.throwIfAborted();
  return entries.filter(entry => entry.source !== 'registry' && !entry.error);
}

export async function projectSettings(profile: string, project: string, signal: AbortSignal) {
  return (await readProjectSettings(profile, project, signal)).settings;
}
