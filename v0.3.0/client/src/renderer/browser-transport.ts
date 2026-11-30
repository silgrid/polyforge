import { LOCAL_ORIGIN } from '../launcher/bridge.ts';
import type { Connection, Transport } from '../shared/contract.ts';
import { httpsOrigin, PiWeb } from '../shared/pi-web.ts';
import { call, workstationTransport } from './transport.ts';

export interface BrowserTransport extends Transport {
  readonly origin: string;
  resume(): Promise<Connection | undefined>;
  signOut(): Promise<void>;
}

export function browserTransport(): BrowserTransport {
  const origin = location.origin === LOCAL_ORIGIN ? LOCAL_ORIGIN : httpsOrigin(location.origin);
  const makeApi = () => new PiWeb(origin, 'browser');
  const transport = workstationTransport(address => {
    const target = origin === LOCAL_ORIGIN ? address : httpsOrigin(address);
    if (target !== origin) throw new Error('工作站地址必须等于当前页面的源地址。');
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
