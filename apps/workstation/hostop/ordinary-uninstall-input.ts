import type { Readable, Writable } from 'node:stream';
import type { OrdinaryUninstallSystem, SystemResult } from './ordinary-uninstall.ts';

/** This pipe carries one system exit result, never approval input. */
export function ordinaryUninstallInput(input: Readable, output: Writable): OrdinaryUninstallSystem {
  return { apply(token, signal) {
    return new Promise<SystemResult>(resolve => {
      let line = '';
      const finish = (reply: SystemResult) => {
        input.pause();
        input.off('data', data).off('end', end).off('error', interrupted).off('close', interrupted);
        signal.removeEventListener('abort', interrupted);
        resolve(reply);
      };
      const interrupted = () => finish({ status: 'unknown' });
      const data = (chunk: Buffer) => {
        if (line.length + chunk.length > 256) return interrupted();
        line += chunk.toString('utf8');
      };
      const end = () => {
        if (line === 'cancel\n') return finish({ status: 'not-dispatched' });
        try {
          if (!/^[^\n]+\n(?![\s\S])/.test(line)) return interrupted();
          const { code, stdout = '', ...extra } = JSON.parse(line);
          if (Object.keys(extra).length || !Number.isInteger(code) || code < 0 || code > 255 || typeof stdout !== 'string') return interrupted();
          finish({ status: 'reply', code, stdout, stderr: '' });
        } catch { interrupted(); }
      };
      if (signal.aborted || input.readableEnded || input.destroyed) return interrupted();
      input.on('data', data).once('end', end).once('error', interrupted).once('close', interrupted);
      signal.addEventListener('abort', interrupted, { once: true });
      output.write(`polyforge-ordinary-uninstall-apply ${token}\n`);
    });
  } };
}
