import { createContext } from 'react';

export type OpenWebTab = (address: string) => void;

export const OpenWebTabContext = createContext<OpenWebTab | undefined>(undefined);

export const PreviewOriginContext = createContext<string | null | undefined>(undefined);
