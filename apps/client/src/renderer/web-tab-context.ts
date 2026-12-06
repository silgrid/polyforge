// 端口 (PORTS, polyforge#308): what opens a dev server's page in a 网页 tab of the selected pane (App.tsx, WebTab.tsx).
// The page provides it on a desktop only; without it (a phone, the Android app) a preview address opens as before, in
// a page of its own.
import { createContext } from 'react';

/** Opens /preview/<port><path> in a 网页 tab: the port's tab when one is open, else a new one in the selected pane. */
export type OpenWebTab = (port: number, path?: string) => void;

export const OpenWebTabContext = createContext<OpenWebTab | undefined>(undefined);
