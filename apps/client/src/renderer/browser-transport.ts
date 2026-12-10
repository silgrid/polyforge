import type { Connection, Transport } from '../shared/contract.ts';
import { PiWeb } from '../shared/pi-web.ts';
import { clientApp } from './client-workstations.ts';
import { loginRenewal, setPageRelogin } from './host-login.ts';
import type { LoginRenewal } from './host-login.ts';
import { call, workstationTransport } from './transport.ts';

export interface BrowserTransport extends Transport {
  readonly origin: string;
  resume(): Promise<Connection | undefined>;
  signOut(): Promise<void>;
}

/**
 * The page's own host, whatever its name and over HTTPS or plain HTTP (the host's certificate is the system's
 * business): every request stays same-origin and the browser's login cookie authenticates it. A request that meets a
 * lost login waits for `renewal`, then goes again (pi-web.ts request).
 */
export function browserTransport(): BrowserTransport & {
  /** The page's one way back from a lost login; LoginRenewal.tsx shows its prompt. */
  readonly renewal: LoginRenewal;
} {
  const origin = location.origin;
  const renewal = loginRenewal({
    app: clientApp,
    signIn: async (password, signal) => {
      const api = new PiWeb(origin, 'browser');
      const abort = () => api.close();
      signal.addEventListener('abort', abort, { once: true });
      try { await api.authenticate({ address: origin, auth: 'cookie', password }); }
      finally {
        signal.removeEventListener('abort', abort);
        api.close();
      }
    },
    now: () => Date.now(),
  });
  // The pages' own requests (fetchWithLogin) wait for the same renewal.
  setPageRelogin(() => renewal.renew());
  const makeApi = () => new PiWeb(origin, 'browser', undefined, () => renewal.renew());
  const transport = workstationTransport(address => {
    if (address.trim() !== origin && address.trim() !== `${origin}/`) throw new Error('主机地址必须等于当前页面的源地址。');
    return makeApi();
  });

  return {
    ...transport,
    // The page's own sign-in is a new login too: whatever waited for one goes on.
    async call(action, input, signal) {
      const reply = await transport.call(action, input, signal);
      if (action === 'connect' && reply.ok) renewal.reset();
      return reply;
    },
    // A harness read that finds the login lost expires the connection: the page shows its own sign-in (App.tsx
    // expireConnection), and the renewal's prompt and notice give way to it.
    async harnessInstallations(...args) {
      const result = await transport.harnessInstallations(...args);
      if (result.kind === 'expired') renewal.standDown();
      return result;
    },
    async setHarnessRegistry(...args) {
      const result = await transport.setHarnessRegistry(...args);
      if (result.kind === 'expired') renewal.standDown();
      return result;
    },
    async installHarnessNode(...args) {
      const result = await transport.installHarnessNode(...args);
      if (result.kind === 'expired') renewal.standDown();
      return result;
    },
    origin,
    renewal,
    async resume() {
      const api = makeApi();
      try {
        if (!await api.hasBrowserSession()) return;
      } finally { api.close(); }
      return call(transport, 'connect', { address: origin, auth: 'none', password: '' });
    },
    async signOut() {
      const api = makeApi();
      try { await api.signOutBrowser(); }
      finally { api.close(); }
      renewal.standDown();
      await call(transport, 'disconnect', null);
    },
  };
}
