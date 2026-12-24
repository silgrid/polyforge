import type { HostStatus } from '@polyforge/host';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';

/** 主机就绪：station、AIHub 在跑且页面端口在监听（检查窗口与自动启动轮询共用这一份）。 */
export function hostReady(status: HostStatus): boolean {
  return status.services.station.running && status.services.aihub.running && status.ports.page.listening;
}

export type HostVerdict = 'not-installed' | 'busy' | 'interrupted' | 'held' | 'stopped' | 'failed' | 'unreachable' | 'ok';
/** 检查窗口最上面的结论：按顺序取第一个成立的。`entryDown`：打开窗口的入口仍连不上这台主机。 */
export function hostVerdict(status: HostStatus, entryDown: boolean): HostVerdict {
  if (!status.installed || status.current === null) return 'not-installed';
  if (status.hostOp !== null) return status.hostOp.ownerAlive ? 'busy' : 'interrupted';
  if (status.hold) return 'held';
  if (!status.supervisor.running) return 'stopped';
  if (!hostReady(status)) return 'failed';
  return entryDown ? 'unreachable' : 'ok';
}

/** 打开主机时的恢复流程遇到主机操作或暂停的说明句。 */
export function hostBusyMessage(status: HostStatus): string | undefined {
  const { hold, hostOp: op } = status, { busy, install, hostCheck } = WORKSTATION_COPY;
  if (op === null) return hold ? hostCheck.holdBody : undefined;
  return op.ownerAlive ? hostCheck.opBody(busy.kind[op.kind as keyof typeof busy.kind] ?? op.kind, install.step[op.step as keyof typeof install.step] ?? op.step, op.client) : hostCheck.opInterruptedBody;
}

export const HOST_READY_TIMEOUT_MS = 60_000;
export const HOST_READY_POLL_MS = 2_500;
