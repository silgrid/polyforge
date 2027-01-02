import { useCallback, useEffect, useState } from 'react';
import { matchWorkspace } from '@polyforge/contract';
import type { FilesWorkspace } from '../kit/open-in-files.ts';
import { within } from './file-entry.ts';

export type LocatedFile = { place: FilesWorkspace; path: string };

export function locateFile(places: readonly FilesWorkspace[], path: string): LocatedFile | undefined {
  const owner = matchWorkspace(places, path);
  const place = places.find(item => item.path === owner);
  return place && { place, path: path.slice(place.path.length + 1) };
}

export function fileReference(path: string, cwd?: string): string {
  const name = cwd && within(path, cwd) ? path.slice(cwd.length + 1) : path;
  return `@${/[\s"\\]/.test(name) ? JSON.stringify(name) : name}`;
}

export function useFileFolds(session?: { id: string; cwd: string }) {
  const cwd = session?.cwd.replace(/\/+$/, '') || '';
  const foldKey = `${session?.id ?? ''}\0${cwd}`;
  const [state, setState] = useState<{ key: string; paths: readonly string[] }>({ key: foldKey, paths: [] });
  useEffect(() => {
    setState(current => current.key === foldKey ? current : { key: foldKey, paths: [] });
  }, [foldKey]);
  const folded = state.key === foldKey ? state.paths : [];
  const setFolded = useCallback((paths: readonly string[]) => setState({ key: foldKey, paths }), [foldKey]);
  return { folded, setFolded };
}

export function scrollIntoContainer(element: Element, selector: string): void {
  const container = element.closest<HTMLElement>(selector);
  if (!container) return;
  const box = element.getBoundingClientRect();
  const frame = container.getBoundingClientRect();
  if (box.top >= frame.top && box.bottom <= frame.bottom) return;
  container.scrollTop += box.top - frame.top - (frame.height - box.height) / 2;
}
