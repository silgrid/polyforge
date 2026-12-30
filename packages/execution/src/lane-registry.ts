import type { LaneRegistry } from '@polyforge/workflow/host';

export function laneRegistry(hub: { doRaw(method: string, path: string, body?: unknown): Promise<Buffer | null> }): LaneRegistry {
  return {
    async archive(name, version) {
      const raw = await hub.doRaw('GET', `/api/v1/workflows/${encodeURIComponent(name)}/versions/${version}`);
      if (!raw) throw new Error('AIHub 注册表无响应');
      return JSON.parse(raw.toString());
    },
  };
}
