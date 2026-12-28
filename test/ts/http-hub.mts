import { AihubClient, type ClientOptions } from '@polyforge/hub';
import { httpTransport } from '../../apps/station/src/engine/hub-transport.ts';

export function httpHub(server: string, key: string, options: Omit<ClientOptions, 'transport'> = {}) {
  return new AihubClient(server, key, { ...options, transport: httpTransport });
}
