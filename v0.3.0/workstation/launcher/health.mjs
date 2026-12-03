// The fd 3 line protocol to stage 0 (boot/CONTRACT.md §I1.9–§I1.10): ALIVE at once and every 2 s from a timer in the
// event loop (the contract allows at most 5 s between lines and wants the first within 10 s), READY once after the
// release serves, FAIL <code> before a failed start exits, REASON <code> for what a rollback left behind, and the
// COMMITTED <transition-id> line stage 0 sends back. Without PF_BOOT_FD (a CLI, settle) every call is a no-op.
import { Socket } from 'node:net';
import { codePattern } from './common.mjs';

export const aliveMs = 2000;

export function openHealth(env = process.env) {
  const listeners = new Set();
  let socket;
  let timer;
  let ready = false;
  if (env.PF_BOOT_FD === '3') {
    try {
      socket = new Socket({ fd: 3, readable: true, writable: true });
      socket.on('error', () => { socket = undefined; });
      let rest = '';
      socket.on('data', chunk => {
        const lines = (rest + chunk.toString('utf8')).split('\n');
        rest = lines.pop().slice(-512);
        for (const line of lines) {
          const match = /^COMMITTED ([0-9a-f-]{36})$/.exec(line);
          if (match) for (const listener of listeners) listener(match[1]);
        }
      });
      // The heartbeat never keeps the process alive on its own.
      socket.unref();
    } catch { socket = undefined; }
  }
  const send = line => new Promise(resolve => {
    if (!socket || socket.destroyed) return resolve();
    socket.write(`${line}\n`, () => resolve());
  });
  if (socket) {
    void send('ALIVE');
    timer = setInterval(() => void send('ALIVE'), aliveMs);
    timer.unref();
  }
  return {
    active: !!socket,
    ready() {
      if (ready) return Promise.resolve();
      ready = true;
      return send('READY');
    },
    fail(code) { return send(`FAIL ${codePattern.test(code) ? code : 'stage1-failed'}`); },
    reason(code) { return codePattern.test(code) ? send(`REASON ${code}`) : Promise.resolve(); },
    onCommitted(listener) { listeners.add(listener); },
    close() { clearInterval(timer); },
  };
}
