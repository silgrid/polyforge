// What opens a page of the host's preview origin — a dev server's or a static one — in a 网页 tab of the selected pane
// (App.tsx, WebTab.tsx). The page provides it when the host names a preview origin (the host's name on another port,
// where such a page is of another origin than this page and its window), but in the iPhone app; without it, and for a dev
// server's page on a phone, a preview address opens in a page of its own.
import { createContext } from 'react';

/**
 * Opens an address a 网页 tab shows (preview-link.ts previewTarget): the open tab of its port, folder or file goes there
 * and loads it anew, else a new tab in the selected pane.
 */
export type OpenWebTab = (address: string) => void;

export const OpenWebTabContext = createContext<OpenWebTab | undefined>(undefined);

/** The host's preview origin as its port list names it (GET /api/preview/ports); undefined until read, null for none. */
export const PreviewOriginContext = createContext<string | null | undefined>(undefined);
