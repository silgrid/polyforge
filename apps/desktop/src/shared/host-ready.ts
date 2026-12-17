import type { HostStatus } from '@polyforge/host';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';

/** 主机就绪：station、AIHub 在跑且页面端口在监听（HostCheckWindow 与自动启动轮询共用这一份）。 */
export function hostReady(status: HostStatus): boolean {
  return status.services.station.running && status.services.aihub.running && status.ports.page.listening;
}

/** 忙碌卡的说明句（HostCheckWindow 与打开主机时的恢复流程共用这一份）。 */
export function hostBusyMessage(status: HostStatus): string | undefined {
  const { hold, hostOp: op } = status, { busy, install, hostCheck } = WORKSTATION_COPY;
  if (op === null) return hold ? hostCheck.holdBody : undefined;
  return op.ownerAlive ? hostCheck.opBody(busy.kind[op.kind as keyof typeof busy.kind] ?? op.kind, install.step[op.step as keyof typeof install.step] ?? op.step, op.client) : hostCheck.opInterruptedBody;
}

export const HOST_READY_TIMEOUT_MS = 60_000;
export const HOST_READY_POLL_MS = 2_500;
