import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '../../../../packages/contract/src/index.ts';
import { fileLinkName, ownWwwAddress, resolveFileLink } from './file-link.ts';
import type { FileLinkTarget, FileMatch, FileSearchResult, WorkspaceSearchResult } from './file-link.ts';
import { useOpenInFiles } from './open-in-files.ts';
import type { OpenInFilesResult } from './open-in-files.ts';
import { readSessionRoute, sessionRouteFailure } from './session-upload.ts';
import { SessionIcon } from './SessionIcon.tsx';

/** Opens a reply's file in the files panel; none outside a session's messages (a file's own Markdown preview, say). */
type OpenFileLink = (target: FileLinkTarget) => void;
const FileLinkContext = createContext<OpenFileLink | undefined>(undefined);
export const FileLinkProvider = FileLinkContext.Provider;
export const useFileLinkOpen = () => useContext(FileLinkContext);

/** A reply's file path (SafeSessionMarkdown.tsx): link-coloured, a button that opens it in the files panel. */
export function FileLinkButton({ target, open, children }: { target: FileLinkTarget; open: OpenFileLink; children: ReactNode }) {
  const name = fileLinkName(target);
  return <button type="button" className="session-file-link" aria-label={name} title={name} onClick={() => open(target)}>
    {children}</button>;
}

/**
 * After a web link to a repository's file (file-link.ts fileLinkFromWebUrl): a small icon that opens the workspace's copy
 * in the files panel; the link itself still opens the page.
 */
export function FileLinkIcon({ target, open }: { target: FileLinkTarget; open: OpenFileLink }) {
  const name = fileLinkName(target);
  return <button type="button" className="session-file-link-icon" aria-label={name} title={name} onClick={() => open(target)}>
    <SessionIcon name="file" /></button>;
}

/** The host's file-search route (workstation/service/files.ts searchSessionFiles). */
async function searchFiles(sessionId: string, path: string, signal: AbortSignal): Promise<FileSearchResult> {
  const { ok, status, body } = await readSessionRoute(sessionId, 'file-search', path, signal);
  if (status === 404) return { error: '主机上已没有这个会话。' };
  if (!ok) return { error: sessionRouteFailure(status, '目录') };
  const { matches, truncated } = body;
  if (Array.isArray(matches) && matches.every(match => typeof match === 'string') && typeof truncated === 'boolean') {
    return { matches, truncated };
  }
  return { error: '主机返回了无效的查找结果。' };
}

/**
 * The host's workspace-search (files.ts searchWorkspaces, FILELINK2): an absolute path's registered workspace, or a
 * relative path in the host's other workspaces.
 */
async function searchWorkspaces(sessionId: string, path: string, signal: AbortSignal): Promise<WorkspaceSearchResult> {
  const { ok, status, body } = await readSessionRoute(sessionId, 'workspace-search', path, signal);
  if (status === 404) return { error: '主机上已没有这个会话。' };
  if (!ok) return { error: sessionRouteFailure(status, '目录') };
  const { matches, truncated } = body;
  const text = (value: unknown): value is string => typeof value === 'string';
  if (!Array.isArray(matches) || typeof truncated !== 'boolean') return { error: '主机返回了无效的查找结果。' };
  const found: Required<FileMatch>[] = [];
  for (const match of matches as Record<string, unknown>[]) {
    if (!text(match?.path) || !text(match.workspace) || !text(match.name) || !text(match.root)) return { error: '主机返回了无效的查找结果。' };
    found.push({ path: match.path, workspace: { id: match.workspace, name: match.name, path: match.root } });
  }
  return { matches: found, truncated };
}

type Notice =
  | { kind: 'searching'; path: string }
  | { kind: 'message'; text: string }
  | { kind: 'choose'; target: FileLinkTarget; matches: FileMatch[]; truncated: boolean };

/**
 * A workspace's static page (www/) in a page of its own: through the page's own host, which sends the browser on to its
 * preview origin (workstation/service/www.ts).
 */
function openPage(href: string): void {
  window.open(href, '_blank', 'noopener,noreferrer');
}

/** A superseded click's further opens: nothing happens, and its outcome is not shown. */
const superseded: OpenInFilesResult = { ok: false, reason: 'no-session', message: '' };

/**
 * A session's file links: `open` for its replies, and the notice its click may leave above the composer — the search under
 * way, the files to choose from, or why nothing opened. A newer click replaces an older one still being resolved. No
 * `open` (paths stay text, as before) outside the App, which has no files panel.
 */
export function useFileLinks(session: { id: string; cwd: string; workspace: string | null }) {
  const openInFiles = useOpenInFiles();
  const [notice, setNotice] = useState<Notice>();
  const serial = useRef(0);
  const search = useRef<AbortController>(undefined);
  const { id, cwd } = session;
  const root = session.workspace ?? cwd;

  const open = useMemo<OpenFileLink | undefined>(() => openInFiles && (target => {
    const mine = ++serial.current;
    const current = () => mine === serial.current;
    search.current?.abort();
    const controller = search.current = new AbortController();
    setNotice(undefined);
    // Opened within the click itself where it can be, so no popup blocker takes it for a script's window.
    const own = ownWwwAddress({ sessionId: id, cwd, root }, target.path);
    if (own) return openPage(own);
    void resolveFileLink({ sessionId: id, cwd, root }, target, {
      open: request => current() ? openInFiles(request) : Promise.resolve(superseded),
      search: (sessionId, path) => searchFiles(sessionId, path, controller.signal),
      searchWorkspaces: (sessionId, path) => searchWorkspaces(sessionId, path, controller.signal),
      searching: () => { if (current()) setNotice({ kind: 'searching', path: target.path }); },
    }).then(outcome => {
      if (!current()) return;
      if (outcome.kind === 'web') return openPage(outcome.href);
      setNotice(outcome.kind === 'opened' ? undefined : outcome.kind === 'message' ? { kind: 'message', text: outcome.text }
        : { kind: 'choose', target, matches: outcome.matches, truncated: outcome.truncated });
    }, error => {
      if (current() && !controller.signal.aborted) setNotice({ kind: 'message', text: errorText(error) });
    });
  }), [openInFiles, id, cwd, root]);

  const dismiss = () => {
    serial.current += 1;
    search.current?.abort();
    setNotice(undefined);
  };
  const choose = (target: FileLinkTarget, { path, workspace }: FileMatch) => {
    if (!openInFiles) return;
    const mine = ++serial.current;
    setNotice(undefined);
    void openInFiles({ sessionId: id, path, ...workspace && { workspace }, ...target.line && { line: target.line },
      ...target.column && { column: target.column } })
      .then(result => { if (mine === serial.current && !result.ok) setNotice({ kind: 'message', text: result.message }); });
  };

  const view = !notice ? null
    : notice.kind === 'searching' ? <p className="session-notice" role="status">正在工作空间里查找 {notice.path}…</p>
    : notice.kind === 'message' ? <div className="session-notice session-notice-action" role="alert">{notice.text}
      <button type="button" className="session-link" onClick={dismiss}>关闭</button></div>
    : <FileChoices key={serial.current} notice={notice} onChoose={match => choose(notice.target, match)} onCancel={dismiss} />;
  return { open, notice: view };
}

/**
 * Several files match a link's path: each one — with its workspace's name when it lies in another registered workspace
 * — to open, and 取消; the first takes the focus, Esc cancels.
 */
function FileChoices({ notice, onChoose, onCancel }: {
  notice: Extract<Notice, { kind: 'choose' }>; onChoose: (match: FileMatch) => void; onCancel: () => void;
}) {
  const first = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { first.current?.focus({ preventScroll: true }); }, []);
  const { target, matches, truncated } = notice;
  return <div className="session-notice session-file-choices" role="group" aria-label={`选择要打开的 ${target.path}`}
    onKeyDown={event => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onCancel();
    }}>
    <p>{matches.some(match => match.workspace) ? '本主机的工作空间里' : '工作空间里'}有 {matches.length} 个 {target.path}
      {truncated ? '（文件太多，只查找了一部分）' : ''}，选择要打开的：</p>
    <ul>
      {matches.map((match, index) => <li key={`${match.workspace?.id ?? ''}:${match.path}`}>
        <button ref={index ? undefined : first} type="button" className="session-file-choice"
          title={fileLinkName({ ...target, path: match.workspace ? `${match.workspace.path}/${match.path}` : match.path })}
          onClick={() => onChoose(match)}>
          {match.workspace && <><span className="session-file-choice-workspace">{match.workspace.name}</span>{' '}</>}{match.path}</button></li>)}
    </ul>
    <button type="button" className="session-link" onClick={onCancel}>取消</button>
  </div>;
}
