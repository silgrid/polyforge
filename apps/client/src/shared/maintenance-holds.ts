// What holds a host off maintenance, in the page's words: the 调试 panel's host holds and session rows (renderer/debug/)
// and the `detail` of a declined update (shared/bundle-update-reasons.ts), which the Bundle runtime words as
// comma-separated items — a hold's name (`containers`) or `session:<id>:<hold>+<hold>` (workstation/launcher busyDetail).
import { hostHolds, sessionHolds } from '@polyforge/shared';
import type { HostHold, SessionHold } from '@polyforge/shared';

export const hostHoldLabels: Record<HostHold, string> = {
  writes: '有请求正在写入', harnesses: 'Harness 正在安装或更新', terminals: '终端在运行', claudeAccount: 'Claude 登录在进行',
  github: 'GitHub 操作在进行', remote: '对外访问的操作在进行', hostEnv: '主机环境在安装', containers: '容器引擎的操作在进行',
  systemPackages: '系统软件包在安装', rebuild: '重建环境在运行',
};

export const sessionHoldLabels: Record<SessionHold, string> = {
  turn: '本轮运行中', awaitingInput: '等待输入', runtimeBusy: '运行时报告忙', starting: '运行时启动中', retiring: '运行时退出中',
  dispatching: '派发中', delivering: '投递中', controlling: '控制中', forking: '分支中',
};

const word = /^[a-z][a-zA-Z]{0,31}$/;
const sessionItem = /^session:([A-Za-z0-9_-]{1,128}):([a-zA-Z+]{1,300})$/;
const isHostHold = (value: string): value is HostHold => (hostHolds as readonly string[]).includes(value);
const isSessionHold = (value: string): value is SessionHold => (sessionHolds as readonly string[]).includes(value);

/** A session as the page names it without its title: the start of its id. */
export const shortSession = (id: string) => id.length > 10 ? id.slice(0, 8) : id;

/** One session's holds, e.g. 「会话 0c9e2d4a（本轮运行中、运行时报告忙）」; a hold this page does not know reads as its name. */
export function sessionHoldText(id: string, holds: readonly string[]): string {
  return `会话 ${shortSession(id)}（${holds.map(hold => isSessionHold(hold) ? sessionHoldLabels[hold] : hold).join('、')}）`;
}

/**
 * A declined update's `detail` as one phrase, e.g. 「会话 0c9e2d4a（运行时报告忙）、容器引擎的操作在进行」; undefined for
 * anything else (no detail, or one not worded as the Bundle runtime words it).
 */
export function holdsText(detail: unknown): string | undefined {
  if (typeof detail !== 'string' || !detail || detail.length > 2048) return;
  const parts: string[] = [];
  for (const item of detail.split(',')) {
    const session = sessionItem.exec(item);
    if (session) {
      const holds = session[2].split('+');
      if (!holds.every(hold => word.test(hold))) return;
      parts.push(sessionHoldText(session[1], holds));
    } else if (word.test(item)) parts.push(isHostHold(item) ? hostHoldLabels[item] : item);
    else return;
  }
  return parts.join('、');
}
