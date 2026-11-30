import type { Transport } from '../shared/contract.ts';
import { PiWeb } from '../shared/pi-web.ts';
import { workstationTransport } from './transport.ts';

export function fixtureTransport(): Transport {
  return workstationTransport(address => {
    if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1' ||
      ![location.origin, `${location.origin}/`].includes(address.trim())) {
      throw new Error('测试工作站地址必须等于当前测试服务的源地址。');
    }
    return new PiWeb(location.origin, true);
  });
}
