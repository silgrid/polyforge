// What holds a host off maintenance, in the page's words: the 调试 panel's host holds and session rows (host/debug/).
import type { HostHold, SessionHold } from '@polyforge/contract';

export const hostHoldLabels: Record<HostHold, string> = {
  writes: '有请求正在写入', harnesses: 'Harness 正在安装或更新', terminals: '终端在运行', claudeAccount: 'Claude 登录在进行',
  agyAccount: 'Antigravity 登录在进行', github: 'GitHub 操作在进行',
};

export const sessionHoldLabels: Record<SessionHold, string> = {
  turn: '本轮运行中', awaitingInput: '等待输入', runtimeBusy: '运行时报告忙', starting: '运行时启动中', retiring: '运行时退出中',
  dispatching: '派发中', delivering: '投递中', controlling: '控制中', forking: '分支中',
};
