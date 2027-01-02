import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch } from 'react';
import { matchWorkspace } from '@polyforge/contract';
import type { Connection, Session, Workspace, WorkspaceIndex } from '@polyforge/contract';
import { fileEdits, fileReference, isDirty, locateFile, useFileDownload, useFileFolds, within } from '@polyforge/ui/files/model';
import type { FileAt } from '@polyforge/ui/files/model';
import { openInFilesFailure, probeSessionPath, resolveOpenInFiles, targetLine } from '@polyforge/ui/kit/browser';
import type { FileReveal, FilesWorkspace, OpenInFiles } from '@polyforge/ui/kit/browser';
import { toast } from '@polyforge/ui/kit/components';
import type { SidePanelChoice } from '@polyforge/ui/kit/state';
import { fileTab, isFileTab, isSessionTab } from '@polyforge/ui/session/model';
import type { Pane, PaneAction, Tab } from '@polyforge/ui/session/model';
import type { ComposerState } from '@polyforge/ui/session/pane';
import type { CenterPage } from './reload-place.ts';

const gone = '这个文件所在的目录已经不在此主机上。';

export type ClosingFile = { pane: number; path: string; label: string; saving: boolean };

type Options = {
  connection?: Connection;
  phone: boolean;
  viewport: number;
  railFolded: boolean;
  panes: Pane[];
  selectedPane: number;
  shownTab?: Tab;
  session?: Session;
  all: readonly Session[];
  registered: readonly Workspace[];
  workspaceIndex?: WorkspaceIndex;
  workspaceError?: string;
  dataBlocked?: string;
  dispatchPanes: Dispatch<PaneAction>;
  setCenterPage: (page: CenterPage) => void;
  setMobileNav: (open: boolean) => void;
  setPanel: (value: SidePanelChoice, page?: CenterPage) => void;
  reloadWorkspaces: () => Promise<unknown>;
  updateSessionComposer: (key: string, id: string, update: (current: ComposerState) => ComposerState) => void;
  openTerminalAt: (place: FilesWorkspace, folder: string) => void;
};

type LinkContext = {
  connected: boolean;
  phone: boolean;
  selected: number;
  panes: Pane[];
  dispatchPanes: Dispatch<PaneAction>;
  showPhoneFiles: () => void;
  openTreeAnchor: () => void;
  openFileTab: (path: string, openOptions?: { pane?: number; line?: number }) => void;
  reloadWorkspaces: () => Promise<unknown>;
  reveal: (path: string, kind: 'file' | 'directory', line?: number) => void;
};

function resolveFileSession(panes: readonly Pane[], session: Session | undefined, recentIds: readonly string[]) {
  if (session) return session;
  const openSessions = panes.flatMap(pane => pane.tabs.filter(isSessionTab));
  for (const id of recentIds) {
    const found = openSessions.find(row => row.id === id);
    if (found) return found;
  }
  const activeOther = panes.map(pane => pane.tabs.find(tab => tab.id === pane.active)).find(isSessionTab);
  return activeOther ?? openSessions[0];
}

function buildFilePlaces(
  workspaceIndex: WorkspaceIndex | undefined,
  registered: readonly Workspace[],
  all: readonly Session[],
  activeSession: Session | undefined,
): { places: FilesWorkspace[]; roots: FilesWorkspace[] } {
  if (!workspaceIndex) return { places: [], roots: [] };
  const sessionDir = activeSession?.cwd.replace(/\/+$/, '');
  const extras = [...all.filter(row => row.id === activeSession?.id), ...all]
    .filter(row => row.cwd && !matchWorkspace(registered, row.cwd))
    .map(row => {
      const path = row.cwd.replace(/\/+$/, '');
      return { id: row.id, name: sessionDir === path ? '会话目录' : path, path };
    });
  const places: FilesWorkspace[] = [...registered, ...extras];
  const home = activeSession && matchWorkspace(places, activeSession.cwd);
  const roots = [
    ...places.filter(place => place.path === home).slice(0, 1),
    ...registered.filter(place => !place.disabled && place.path !== home),
  ];
  return { places, roots };
}

function findSessionPane(ctx: LinkContext, sessionId: string) {
  if (!ctx.connected) return undefined;
  for (const pane of ctx.panes) {
    const row = pane.tabs.find(item => item.id === pane.active);
    if (isSessionTab(row) && row.id === sessionId) return { pane: pane.id, row };
  }
}

function useOpenInFilesCallback(context: LinkContext): OpenInFiles {
  const ref = useRef(context);
  ref.current = context;
  return useCallback<OpenInFiles>(async request => {
    const found = findSessionPane(ref.current, request.sessionId);
    const result = await resolveOpenInFiles(request, found && { id: found.row.id, cwd: found.row.cwd }, probeSessionPath);
    if (!result.ok) return result;
    const ctx = ref.current;
    const now = findSessionPane(ctx, request.sessionId);
    if (!now) return openInFilesFailure('no-session', request.path);
    const root = request.workspace?.path ?? now.row.cwd.replace(/\/+$/, '');
    const fullPath = result.path ? `${root}/${result.path}` : root;
    const line = targetLine(request.line);
    if (ctx.phone) {
      if (now.pane !== ctx.selected) ctx.dispatchPanes({ type: 'select', pane: now.pane });
      ctx.showPhoneFiles();
      if (request.workspace) void ctx.reloadWorkspaces();
      ctx.reveal(fullPath, result.kind, line);
      return result;
    }
    if (request.workspace) await ctx.reloadWorkspaces();
    const latest = ref.current;
    if (result.kind === 'file') {
      latest.openFileTab(fullPath, { pane: now.pane, line });
      latest.reveal(fullPath, 'file', line);
    } else {
      if (now.pane !== latest.selected) latest.dispatchPanes({ type: 'select', pane: now.pane });
      latest.reveal(fullPath, 'directory');
      latest.openTreeAnchor();
    }
    return result;
  }, []);
}

export function useDesktopFiles(options: Options) {
  const {
    connection, phone, viewport, railFolded, panes, selectedPane, shownTab, session, all, registered,
    workspaceIndex, workspaceError, dataBlocked, dispatchPanes, setCenterPage, setMobileNav, setPanel,
    reloadWorkspaces, updateSessionComposer, openTerminalAt,
  } = options;
  const recentSessions = useRef<string[]>([]);
  if (session && recentSessions.current[0] !== session.id) {
    recentSessions.current = [session.id, ...recentSessions.current.filter(id => id !== session.id)];
  }
  const fileSession = resolveFileSession(panes, session, recentSessions.current);
  const { places: filePlaces, roots: fileRoots } = buildFilePlaces(workspaceIndex, registered, all, phone ? session : fileSession);
  const { folded, setFolded } = useFileFolds(connection && fileSession);
  const { downloading, downloadNotice, downloadFailure, download, clearDownloadFailure } = useFileDownload();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const railButton = useRef<HTMLButtonElement>(null);
  const foldButton = useRef<HTMLButtonElement>(null);
  const [fileRevision, setFileRevision] = useState(0);
  const [fileReveal, setFileReveal] = useState<FileReveal>();
  const revealSerial = useRef(0);
  const [fileTarget, setFileTarget] = useState<{ path: string; line: number; serial: number }>();
  const targetSerial = useRef(0);
  const [closingFile, setClosingFile] = useState<ClosingFile>();
  const askingPath = useRef<string>(undefined);
  askingPath.current = closingFile?.path;

  useEffect(() => { setAnchor(null); }, [phone, railFolded]);
  useEffect(() => { setFileReveal(undefined); }, [phone]);
  useEffect(() => {
    recentSessions.current = [];
    setAnchor(null);
    setFileReveal(undefined);
    setFileTarget(undefined);
    setClosingFile(undefined);
    clearDownloadFailure();
  }, [connection?.key]);

  const unread = dataBlocked ?? (workspaceIndex ? undefined : workspaceError ?? '正在读取工作空间…');
  const missing = unread ?? gone;
  const activeFilePath = isFileTab(shownTab) ? shownTab.path : undefined;
  const viewRevision = `${fileRevision}:${fileSession?.id ?? ''}`;
  const clearFileReveal = useCallback((serial: number) => {
    setFileReveal(current => current?.serial === serial ? undefined : current);
  }, []);

  function placeOf(path: string) {
    return locateFile(filePlaces, path)?.place;
  }
  function toggleTree(button: HTMLElement) {
    setAnchor(current => current ? null : button);
  }
  function closeTree() {
    setAnchor(null);
    setFileReveal(undefined);
  }
  function openTreeAnchor() {
    const button = railFolded ? foldButton.current : railButton.current;
    if (button) setAnchor(button);
  }
  function showPhoneFiles() {
    setMobileNav(false);
    setPanel('files');
  }
  function revealPath(path: string, kind: 'file' | 'directory', line?: number) {
    setFileReveal({ path, kind, line, serial: ++revealSerial.current });
  }
  function refreshFiles() {
    setFileRevision(value => value + 1);
    void reloadWorkspaces();
  }
  function openFileTab(path: string, openOptions?: { pane?: number; line?: number }) {
    const row = fileTab(path);
    if (!row) return;
    setCenterPage('conversation');
    setMobileNav(false);
    if (!phone && viewport <= 1000) setPanel('closed', 'conversation');
    dispatchPanes({ type: 'open', row, pane: openOptions?.pane, fallbackToSelected: true });
    if (openOptions?.line !== undefined) {
      setFileTarget({ path, line: openOptions.line, serial: ++targetSerial.current });
    } else {
      setFileTarget(current => current?.path === path ? undefined : current);
    }
  }
  function saveFile(path: string, overwrite = false) {
    const file = locateFile(filePlaces, path);
    const to: FileAt = file ? { id: file.place.id, path: file.path } : { missing };
    return fileEdits.save(path, to, { overwrite });
  }
  function downloadPath(path: string) {
    const file = locateFile(filePlaces, path);
    if (file) void download({ id: file.place.id, path: file.path }, path);
  }
  function insertReference(path: string) {
    if (!connection || !fileSession) return;
    const cwd = fileSession.cwd.replace(/\/+$/, '') || undefined;
    const reference = fileReference(path, cwd);
    updateSessionComposer(connection.key, fileSession.id, current => ({
      ...current,
      draft: `${current.draft}${current.draft && !/\s$/.test(current.draft) ? ' ' : ''}${reference} `,
    }));
  }
  function closeFileTab(pane: number, path: string) {
    if (isDirty(fileEdits.get(path))) {
      const found = panes.flatMap(item => item.tabs).find(tab => isFileTab(tab) && tab.path === path);
      setClosingFile({ pane, path, label: found?.title ?? path.split('/').at(-1) ?? path, saving: false });
      return;
    }
    fileEdits.discard(path);
    dispatchPanes({ type: 'close-tab', pane, id: `file:${path}` });
  }
  function discardClosingFile() {
    if (!closingFile) return;
    fileEdits.discard(closingFile.path);
    dispatchPanes({ type: 'close-tab', pane: closingFile.pane, id: `file:${closingFile.path}` });
    setClosingFile(undefined);
  }
  async function saveClosingFile() {
    if (!closingFile) return;
    const { pane, path, label } = closingFile;
    setClosingFile({ pane, path, label, saving: true });
    await saveFile(path);
    const saved = !isDirty(fileEdits.get(path));
    const stillAsking = askingPath.current === path;
    if (stillAsking) setClosingFile(undefined);
    if (saved && stillAsking) {
      fileEdits.discard(path);
      dispatchPanes({ type: 'close-tab', pane, id: `file:${path}` });
    } else if (!saved) {
      const row = fileTab(path);
      if (row) dispatchPanes({ type: 'open', row, pane, fallbackToSelected: true });
      if (!stillAsking) toast(`${label} 未保存。`, { tone: 'error' });
    } else {
      toast(`已保存 ${label}。`);
    }
  }
  function onRenamed(from: string, to: string) {
    dispatchPanes({ type: 'rename-file', from, to });
    setFileTarget(current => current && within(current.path, from) ? { ...current, path: to + current.path.slice(from.length) } : current);
  }
  function onDeleted(prefix: string) {
    dispatchPanes({ type: 'close-files', prefix });
    setClosingFile(current => current && within(current.path, prefix) ? undefined : current);
    setFileTarget(current => current && within(current.path, prefix) ? undefined : current);
  }

  const openInFiles = useOpenInFilesCallback({
    connected: Boolean(connection), phone, selected: selectedPane, panes,
    dispatchPanes, showPhoneFiles, openTreeAnchor, openFileTab, reloadWorkspaces, reveal: revealPath,
  });

  return {
    fileSession, filePlaces, fileRoots, folded, setFolded, unread, missing, placeOf, activeFilePath,
    anchor, treeOpen: Boolean(anchor), railButton, foldButton, toggleTree, closeTree,
    fileRevision, viewRevision, refreshFiles, fileReveal, clearFileReveal, fileTarget,
    downloading, downloadNotice, downloadFailure, clearDownloadFailure, downloadPath,
    openFileTab, saveFile, insertReference, canInsert: Boolean(connection && fileSession),
    closingFile, closeFileTab, cancelClosingFile: () => setClosingFile(undefined), discardClosingFile, saveClosingFile,
    onRenamed, onDeleted, openTerminalAt, openInFiles,
  };
}
