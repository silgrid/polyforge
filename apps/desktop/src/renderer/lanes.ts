import { laneClient } from '@polyforge/contract';
import { sceneRequest } from '@polyforge/ui/kit/browser';

export const pageLanes = (scope: { workspace: string; project: string }) => laneClient(sceneRequest, scope);

export async function availableLanes(workspace: string, project: string, signal: AbortSignal) {
  const entries = await laneClient(request => sceneRequest({ ...request, signal }), { workspace, project }).list();
  return entries.filter(entry => entry.source !== 'registry');
}
