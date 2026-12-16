// other-pf.ts — the read-only detection of a pf daemon that lives in the account's own home (an
// interactive install the account keeps using): a socket file under ~/.local/share/polyforge that
// answers is one running; a socket file whose connection is refused is a dead daemon's leftover.
// The host's own engine data and config live under its state directory, so the two never meet: the
// answer is only ever a sentence for the user, never a block.
import { statSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

/** Where an account's own pf keeps its daemon socket. */
export const otherPfSocket = (home: string) => join(home, '.local', 'share', 'polyforge', 'daemon.sock');

/**
 * The probe a remote preflight runs in one shell: exit 0 = no other pf, 1 = one is running. Only
 * reads: a socket file test and one connection attempt; anything but a refused connection (an
 * answer, a timeout, a missing curl) counts as running — a false warn is harmless, a missed one is not.
 */
export const otherPfProbe = `sock="$HOME/.local/share/polyforge/daemon.sock"; test -S "$sock" || exit 0; ` +
  `curl --max-time 2 --unix-socket "$sock" http://localhost/ >/dev/null 2>&1; [ "$?" -eq 7 ] || exit 1; exit 0`;

/** The probe's verdict: exit 0 (or a shell that could not run it) is no other pf. */
export const otherPfRunning = (code: number): boolean => code !== 0;

/** The same probe locally (the Mac host's own install): the socket file, then one connection. */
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
