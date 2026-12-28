// The App's open-in-files.ts with its provider also handing the page's entry to file-ide.spec.ts (window.__openInFiles).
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
