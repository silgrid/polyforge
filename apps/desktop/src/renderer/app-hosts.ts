// The phone app's saved hosts for the toolbar's host switcher. The bridge's three members come together; a browser, a Mac app
// (client-workstations.ts) and an older phone app have none, and the page then offers no phone host switcher.
import type { AppHost, AppHostSwitchResult, ClientAppBridge } from '../shared/client-app-bridge.ts';

type HostBridge = Pick<Partial<ClientAppBridge>, 'listHosts' | 'switchHost' | 'openHostList'>;
const appBridge = (): HostBridge | undefined => (window as Window & { polyforgeClient?: HostBridge }).polyforgeClient;

export type PhoneHosts = {
  /** In the app's own order. */
  list(): Promise<AppHost[]>;
  /** This page is replaced once the app has logged in; a failure leaves it, with its reason. */
  switchTo(id: string): Promise<AppHostSwitchResult>;
  /** 「添加主机…」: adding is done in the app's own list. */
  openList(): void;
};

/** Undefined where there is none. */
export function phoneHosts(bridge: HostBridge | undefined = appBridge()): PhoneHosts | undefined {
  const { listHosts, switchHost, openHostList } = bridge ?? {};
  if (typeof listHosts !== 'function' || typeof switchHost !== 'function' || typeof openHostList !== 'function') return undefined;
  return {
    list: () => listHosts.call(bridge),
    switchTo: id => switchHost.call(bridge, id),
    openList: () => openHostList.call(bridge),
  };
}
