// Detects a pf daemon the account itself runs from its home. A socket file whose connection is refused is a dead
// daemon's leftover. The host's own engine lives under its state directory, so the two never meet: the answer is only
// ever a sentence for the user, never a block.
import { statSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

export const otherPfSocket = (home: string) => join(home, '.local', 'share', 'polyforge', 'daemon.sock');

/** One shell line: exit 0 = none, 1 = one is running. Only curl's refused connection (7) counts as none: a false warning is
 * harmless, a missed one is not. */
export const otherPfProbe = `sock="$HOME/.local/share/polyforge/daemon.sock"; test -S "$sock" || exit 0; ` +
  `curl --max-time 2 --unix-socket "$sock" http://localhost/ >/dev/null 2>&1; [ "$?" -eq 7 ] || exit 1; exit 0`;

export const otherPfRunning = (code: number): boolean => code !== 0;

export function detectOtherPf(home: string, timeoutMs = 2000): Promise<boolean> {
  let socket: string;
  try {
    socket = otherPfSocket(home);
    if (!statSync(socket).isSocket()) return Promise.resolve(false);
  } catch { return Promise.resolve(false); }
  return new Promise(resolve => {
    const probe = connect(socket);
    let answered = false;
    const answer = (running: boolean) => {
      if (answered) return;
      answered = true;
      probe.destroy();
      resolve(running);
    };
    probe.setTimeout(timeoutMs, () => answer(true));
    probe.on('connect', () => answer(true));
    probe.on('error', error => answer((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED' && (error as NodeJS.ErrnoException).code !== 'ENOENT'));
  });
}
