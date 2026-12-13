import type { Principal } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';

type HubState = { profile: string; state: string };
type OpenAlert = { id: string; kind: string; subject: string; detail: string; opened_at: string };

export function createAlerts(registry: () => Promise<HubState[]>, open: (profile: string) => Promise<OpenAlert[]>) {
  async function list(_principal: Principal, { verify }: { verify(): void }, _signal: AbortSignal) {
    const hubs = await registry().catch(() => { throw new PfError('HTTP-503', '无法读取 AIHub 列表。'); });
    verify();
    const serving = hubs.filter(row => row.state === 'serving' || row.state === 'degraded');
    const cells = await Promise.all(serving.map(async ({ profile }) => {
      try {
        const alerts = (await open(profile)).map(({ id, kind, subject, detail, opened_at }) => ({ id, kind, subject, detail, openedAt: opened_at }));
        return { profile, alerts };
      } catch (error) {
        return error instanceof PfError && error.code === 'HTTP-404' ? { profile, unsupported: true } : { profile, error: '无法读取告警。' };
      }
    }));
    verify();
    return { cells };
  }
  return { list };
}
