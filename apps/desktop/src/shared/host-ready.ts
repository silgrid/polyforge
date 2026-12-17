import type { HostStatus } from '@polyforge/host';

/** 主机就绪：station、AIHub 在跑且页面端口在监听（HostCheckWindow 与自动启动轮询共用这一份）。 */
export function hostReady(status: HostStatus): boolean {
  return status.services.station.running && status.services.aihub.running && status.ports.page.listening;
}

export const HOST_READY_TIMEOUT_MS = 60_000;
export const HOST_READY_POLL_MS = 2_500;
