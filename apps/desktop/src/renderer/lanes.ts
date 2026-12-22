import { laneClient } from '@polyforge/contract';
import { readProjectSettings } from '@polyforge/ui/hub';
import { sceneRequest } from '@polyforge/ui/kit/browser';

export const pageLanes = (scope: { workspace: string; project: string; profile?: string }) => laneClient(sceneRequest, scope);

export async function availableLanes(workspace: string, project: string, signal: AbortSignal) {
  const entries = await laneClient(request => sceneRequest({ ...request, signal }), { workspace, project }).list();
  signal.throwIfAborted();
  return entries.filter(entry => entry.source !== 'registry' && !entry.error);
}

export async function projectSettings(profile: string, project: string, signal: AbortSignal) {
  return (await readProjectSettings(profile, project, signal)).settings;
}
