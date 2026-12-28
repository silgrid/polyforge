import type { Connection, Transport } from '@polyforge/contract';
import { PageTransport } from '@polyforge/ui/kit/requests';
import { clientApp } from './client-workstations.ts';
import { loginRenewal, setPageRelogin } from '@polyforge/ui/kit/browser';
import type { LoginRenewal } from '@polyforge/ui/kit/browser';
import { call } from '@polyforge/ui/kit/browser';
import { workstationTransport } from './workstation-transport.ts';

export interface BrowserTransport extends Transport {
  readonly origin: string;
  resume(): Promise<Connection | undefined>;
  signOut(): Promise<void>;
}

export function browserTransport(): BrowserTransport & {
  readonly renewal: LoginRenewal;
  readonly subscribeTopic: ReturnType<typeof workstationTransport>['subscribeTopic'];
} {
  const origin = location.origin;
  const renewal = loginRenewal({
    app: clientApp,
    signIn: async (password, signal) => {
      const api = new PageTransport(origin, 'browser');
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
  setPageRelogin(() => renewal.renew());
  const makeApi = () => new PageTransport(origin, 'browser', undefined, () => renewal.renew());
  const transport = workstationTransport(address => {
    if (address.trim() !== origin && address.trim() !== `${origin}/`) throw new Error('主机地址必须等于当前页面的源地址。');
    return makeApi();
  });

  return {
    ...transport,
    async call(action, input, signal) {
      const value = await transport.call(action, input, signal);
      if (action === 'connect') renewal.reset();
      return value;
    },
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
