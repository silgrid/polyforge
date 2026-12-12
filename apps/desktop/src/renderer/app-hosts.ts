// The phone apps' saved hosts for the toolbar's host switcher (owner 12-05 「乙」; M-NAV draws the button and its menu):
// the bridge's listHosts / switchHost / openHostList, present together in a phone app of dev.30 or later. A browser, a
// Mac app (its hosts are `workstations`, client-workstations.ts) and an older phone app have none, and the page then
// offers no phone host switcher.
import type { AppHost, AppHostSwitchResult, ClientAppBridge } from '../shared/client-app-bridge.ts';

type HostBridge = Pick<Partial<ClientAppBridge>, 'listHosts' | 'switchHost' | 'openHostList'>;
const appBridge = (): HostBridge | undefined => (window as Window & { polyforgeClient?: HostBridge }).polyforgeClient;

export type PhoneHosts = {
  /** The app's saved hosts, its list's order, `current` for this page's. */
  list(): Promise<AppHost[]>;
  /** Shows host `id` (this page is replaced once the app has logged in); a failure leaves the page, with its reason. */
  switchTo(id: string): Promise<AppHostSwitchResult>;
  /** The app's own host list (「添加主机…」: adding is done there). */
  openList(): void;
};

/** The phone app's host switcher, or undefined where there is none. */
export function phoneHosts(bridge: HostBridge | undefined = appBridge()): PhoneHosts | undefined {
  const { listHosts, switchHost, openHostList } = bridge ?? {};
  if (typeof listHosts !== 'function' || typeof switchHost !== 'function' || typeof openHostList !== 'function') return undefined;
  return {
    list: () => listHosts.call(bridge),
    switchTo: id => switchHost.call(bridge, id),
    openList: () => openHostList.call(bridge),
  };
}
