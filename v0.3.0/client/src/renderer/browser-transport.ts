import type { Connection, Transport } from '../shared/contract.ts';
import { PiWeb } from '../shared/pi-web.ts';
import { call, workstationTransport } from './transport.ts';

export interface BrowserTransport extends Transport {
  readonly origin: string;
  resume(): Promise<Connection | undefined>;
  signOut(): Promise<void>;
}

/**
 * The page's own host, whatever its name and over HTTPS or plain HTTP (the host's certificate is the system's
 * business): every request stays same-origin and the browser's login cookie authenticates it.
 */
export function browserTransport(): BrowserTransport {
  const origin = location.origin;
  const makeApi = () => new PiWeb(origin, 'browser');
  const transport = workstationTransport(address => {
    if (address.trim() !== origin && address.trim() !== `${origin}/`) throw new Error('主机地址必须等于当前页面的源地址。');
    return makeApi();
  });

  return {
    ...transport,
    origin,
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
      await call(transport, 'disconnect', null);
    },
  };
}
