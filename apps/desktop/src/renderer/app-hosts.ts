import type { AppHost, AppHostSwitchResult, PhoneHostBridge } from '../shared/client-app-bridge.ts';
import { clientApp } from './client-workstations.ts';

export type PhoneHosts = {
  list(): Promise<AppHost[]>;
  switchTo(id: string): Promise<AppHostSwitchResult>;
  openList(): void;
};

export function phoneHosts(bridge = clientApp() as PhoneHostBridge): PhoneHosts {
  return { list: () => bridge.listHosts(), switchTo: id => bridge.switchHost(id), openList: () => bridge.openHostList() };
}
