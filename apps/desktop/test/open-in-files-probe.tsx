// file-ide.spec.ts: the App's open-in-files.ts with its provider also handing the page's entry to the test
// (window.__openInFiles), so the spec can call the entry as a caller in the page (a session's file link) would.
import { useEffect } from 'react';
import type { ProviderProps } from 'react';
import { OpenInFilesContext as RealContext } from '@polyforge/ui/kit/browser';
import type { OpenInFiles } from '@polyforge/ui/kit/browser';

export * from '@polyforge/ui/kit/browser';

function Provider({ value, children }: ProviderProps<OpenInFiles | undefined>) {
  useEffect(() => {
    (window as Window & { __openInFiles?: OpenInFiles }).__openInFiles = value;
  }, [value]);
  return <RealContext.Provider value={value}>{children}</RealContext.Provider>;
}

export const OpenInFilesContext = Object.assign(Object.create(RealContext) as typeof RealContext, { Provider });
