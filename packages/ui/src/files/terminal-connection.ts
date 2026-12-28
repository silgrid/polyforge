import { call, connectionLink } from '@polyforge/ui/kit/browser';
import { errorText, randomUuid } from '@polyforge/contract';
import type { Event, TerminalCommand, Transport } from '@polyforge/contract';

const maxPendingBytes = 64 * 1024;
const queueFullText = '终端输入队列已满，此次输入未发送。';
const tooLargeText = '一次输入超过终端的输入上限（64 KB），未发送；请分段粘贴。';
const connectionTimeoutMs = 20_000;
/** A little over the host's own grace (workspace-shell.ts detachedGraceMs). */
const reconnectMs = 30 * 60_000 + 15_000;
const retryDelaysMs = [250, 1_000, 2_000, 4_000, 8_000];
const retryMaxMs = 10_000;
const goneText = '终端已结束：主机已重启，或断开超过 30 分钟。';
const encoder = new TextEncoder();

function exitLabel(event: Extract<Event, { type: 'terminal-exit' }>): string {
  switch (event.reason) {
    case 'output-limit': return '终端已达到输出上限。';
    case 'timeout': return '终端会话已到期。';
    case 'shutdown': return '主机正在关闭。';
    case 'update': return '主机更新前已关闭终端。';
    case 'failed': return '主机终端进程异常退出。';
    case 'moved': return '终端已在另一个页面接回。';
    default: return typeof event.code === 'number' ? `终端已退出（${event.code}）。` : '终端已退出。';
  }
}

export function connectTerminal({ transport, connection, run, session, host, size, onOutput, onHost, onStatus, onNotice }: {
  transport: Transport; connection: string; run: string; session?: { id: string; path?: string }; host?: string;
  size: () => { cols: number; rows: number };
  onOutput: (data: string | Uint8Array) => void;
  onHost: (host: string) => void;
  onStatus: (status: 'reconnecting' | 'ready' | 'exited' | 'error', message?: string) => void;
  onNotice: (next: string | ((current: string) => string)) => void;
}) {
  const controller = new AbortController();
  const { signal } = controller;
  let channel = run;
  const address = () => ({ key: connection, terminal: channel });
  let ready = false;
  let ended = false;
  let received = 0;
  let generation = 0;
  let deadline = 0;
  let retries = 0;
  let late = 0;
  // An earlier attach that answers late must not undo a newer one.
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingBytes = 0;
  let queue = Promise.resolve();
  const close = () => {
    if (!ended) void call(transport, 'closeTerminal', { ...address(), ...(host && { host }) }).catch(() => undefined);
    ended = true;
  };
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnecting = false;
  const link = connectionLink('terminal', () => {
    if (!reconnecting || signal.aborted) return;
    clearTimeout(readyTimer);
    clearTimeout(retryTimer);
    start();
  });
  const finish = (next: 'exited' | 'error', message: string) => {
    if (signal.aborted) return;
    clearTimeout(readyTimer);
    clearTimeout(retryTimer);
    controller.abort();
    link.dispose();
    close();
    onNotice('');
    onStatus(next, message);
  };
  const reconnect = () => {
    if (signal.aborted) return;
    clearTimeout(readyTimer);
    clearTimeout(retryTimer);
    if (ready) {
      ready = false;
      generation++;
      onNotice('');
    }
    reconnecting = true;
    link.down();
    if (!deadline) {
      deadline = Date.now() + reconnectMs;
      onStatus('reconnecting');
    }
    if (Date.now() >= deadline && ++late > 3) {
      ended = true;
      finish('exited', '无法重新连接主机，终端已断开。');
      return;
    }
    retryTimer = setTimeout(start, retryDelaysMs[retries] ?? retryMaxMs);
    retries++;
  };
  const start = () => {
    if (signal.aborted) return;
    const attaching = host;
    const mine = ++attempt;
    if (attaching) channel = randomUuid();
    readyTimer = setTimeout(() => attaching ? reconnect() : finish('error', '终端连接超时。'), connectionTimeoutMs);
    void call(transport, 'openTerminal', {
      ...address(), ...size(),
      ...(attaching ? { attach: { terminal: attaching, since: received } }
        : session && { id: session.id, ...(session.path && { path: session.path }) }),
    }).then(result => {
      if (result !== 'gone' || mine !== attempt) return;
      ended = true;
      finish('exited', goneText);
    }, (error: unknown) => {
      if (mine !== attempt) return;
      if (attaching) return reconnect();
      ended = true;
      finish('error', errorText(error));
    });
  };
  const clearRefusal = () => onNotice(current => current === queueFullText || current === tooLargeText ? '' : current);
  const enqueue = (...commands: TerminalCommand[]) => {
    if (!ready || signal.aborted) return;
    const costs = commands.map(command => command.type === 'input' ? encoder.encode(command.data).length + 64 : 64);
    const total = costs.reduce((sum, cost) => sum + cost, 0);
    // Half a paste would run its complete lines and drop the rest.
    if (pendingBytes + total > maxPendingBytes) {
      onNotice(total > maxPendingBytes ? tooLargeText : queueFullText);
      return;
    }
    if (commands.some(command => command.type === 'input')) clearRefusal();
    const current = generation;
    commands.forEach((command, index) => {
      pendingBytes += costs[index];
      queue = queue.then(async () => {
        if (!signal.aborted && current === generation) await call(transport, 'terminalInput', { ...address(), ...command });
      }).catch((error: unknown) => {
        if (current !== generation) return;
        if (host) reconnect();
        else finish('error', errorText(error));
      }).finally(() => {
        pendingBytes -= costs[index];
        if (!pendingBytes) onNotice(current => current === queueFullText ? '' : current);
      });
    });
  };
  const unsubscribe = transport.onEvent(({ watch, event }) => {
    if (watch !== channel || signal.aborted) return;
    if (event.type === 'terminal-ready' && !ready) {
      ready = true;
      clearTimeout(readyTimer);
      if (event.offset !== undefined && event.offset > received) {
        onOutput(`${received ? '\r\n' : ''}\x1b[2m[更早的输出超出主机缓冲，未能恢复]\x1b[0m\r\n`);
      }
      if (event.terminal && event.offset !== undefined) {
        received = event.offset;
        if (host !== event.terminal) onHost(event.terminal);
        host = event.terminal;
      }
      deadline = 0;
      retries = 0;
      late = 0;
      reconnecting = false;
      link.up();
      enqueue({ type: 'resize', ...size() });
      onStatus('ready');
    } else if (event.type === 'terminal-output' && ready) {
      const bytes = Uint8Array.from(atob(event.data), character => character.charCodeAt(0));
      received += bytes.length;
      onOutput(bytes);
    } else if (event.type === 'terminal-exit') {
      ended = true;
      finish(event.reason === 'failed' ? 'error' : 'exited', exitLabel(event));
    } else if (event.type === 'lost') {
      if (host) return reconnect();
      ended = true;
      finish('exited', '终端连接已断开。');
    }
  });
  const send = (data: string) => {
    // Split between full Unicode characters.
    const commands: TerminalCommand[] = [];
    for (let start = 0; start < data.length;) {
      let end = Math.min(data.length, start + 2048);
      const last = data.charCodeAt(end - 1);
      if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
      commands.push({ type: 'input', data: data.slice(start, end) });
      start = end;
    }
    enqueue(...commands);
  };
  if (host) deadline = Date.now() + reconnectMs;
  start();
  return {
    send,
    resize: () => enqueue({ type: 'resize', ...size() }),
    dispose: () => {
      clearTimeout(readyTimer);
      clearTimeout(retryTimer);
      controller.abort();
      link.dispose();
      close();
      unsubscribe();
    },
  };
}
