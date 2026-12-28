// The phone app's saved hosts for the toolbar's host switcher.
import type { AppHost, AppHostSwitchResult, PhoneHostBridge } from '../shared/client-app-bridge.ts';
import { clientApp } from './client-workstations.ts';

export type PhoneHosts = {
  /** In the app's own order. */
  list(): Promise<AppHost[]>;
  /** This page is replaced once the app has logged in; a failure leaves it, with its reason. */
  switchTo(id: string): Promise<AppHostSwitchResult>;
  /** 「添加主机…」: adding is done in the app's own list. */
  openList(): void;
};

/** Only in the phone app (phoneShell). */
export function phoneHosts(bridge = clientApp() as PhoneHostBridge): PhoneHosts {
  return { list: () => bridge.listHosts(), switchTo: id => bridge.switchHost(id), openList: () => bridge.openHostList() };
}
