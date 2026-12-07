// 端口 (PORTS, polyforge#308): what opens a dev server's page in a 网页 tab of the selected pane (App.tsx, WebTab.tsx).
// The page provides it on a desktop — a browser or the Mac app — when the host names a preview origin (MAC-WEBTAB:
// the host's name on another port, where a dev page is of another origin than this page and its window); without it
// a preview address opens as before, in a page of its own.
import { createContext } from 'react';

/** Opens /preview/<port><path> in a 网页 tab: the port's tab when one is open, else a new one in the selected pane. */
export type OpenWebTab = (port: number, path?: string) => void;

export const OpenWebTabContext = createContext<OpenWebTab | undefined>(undefined);

/** The host's preview origin as its port list names it (GET /api/preview/ports); undefined until read, null for none. */
export const PreviewOriginContext = createContext<string | null | undefined>(undefined);
