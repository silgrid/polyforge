// 端口 (PORTS, polyforge#308): what opens a dev server's page in a 网页 tab of the selected pane (App.tsx, WebTab.tsx).
// The page provides it in a desktop browser only (webTabsHere); without it a preview address opens as before, in a page
// of its own.
import { createContext } from 'react';
import { onPhone } from './mobile-shell.ts';

/** Opens /preview/<port><path> in a 网页 tab: the port's tab when one is open, else a new one in the selected pane. */
export type OpenWebTab = (port: number, path?: string) => void;

export const OpenWebTabContext = createContext<OpenWebTab | undefined>(undefined);

/**
 * Whether this page opens 网页 tabs: a desktop browser's only. The Mac app's host page carries the app's bridges
 * (polyforgeClient, polyforgeLocalWorkstation: the host key, adding hosts, SSH installs) on its window, which a dev
 * server's page in a same-origin iframe would reach through `parent`; there a preview opens in the app's own window
 * without them (main/index.ts openPreview), as in dev.31. A phone, its apps included, opens a page of its own.
 */
export function webTabsHere(win: Window = window): boolean {
  return !onPhone(win) && !('polyforgeClient' in win) && !('polyforgeLocalWorkstation' in win);
}
