// Which of a reply's links and inline code name a file, and how a click finds it in any registered workspace of the
// host. Plain text is never scanned for paths, and nothing here asks the host while a reply renders: a path is found on
// its click.
import { sessionRelativePath } from './open-in-files.ts';
import type { FilesWorkspace, OpenInFilesRequest, OpenInFilesResult } from './open-in-files.ts';

export type FileLinkTarget = { path: string; line?: number; column?: number };

// The host's limits on a path (packages/files/src/files.ts).
const maxPathBytes = 4_096;
const maxNameBytes = 255;
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** Files without an extension that a reply names by name alone. */
const namedFiles = new Set(['Makefile', 'GNUmakefile', 'Dockerfile', 'Containerfile', 'Caddyfile', 'Justfile', 'Procfile',
  'Gemfile', 'Rakefile', 'Vagrantfile', 'Jenkinsfile', 'LICENSE', 'NOTICE', 'README', 'CHANGELOG', 'AUTHORS', 'CODEOWNERS']);
const dotFiles = new Set(['.gitignore', '.gitattributes', '.gitmodules', '.dockerignore', '.editorconfig', '.env', '.npmrc',
  '.nvmrc', '.prettierrc', '.eslintrc', '.bashrc', '.zshrc', '.profile', '.tool-versions']);
/**
 * These make a lone name in inline code a file (`routing_host.rs`); a lone `name.word` is too often code (`JSON.parse`,
 * `process.env`). A name under a folder (`lib/foo.bar`) needs only some extension.
 */
const fileExtensions = new Set(`rs go ts tsx js jsx mjs cjs mts cts py pyi rb java kt kts swift c h cc cpp cxx hpp hh cs
  scala sh bash zsh fish ps1 sql md mdx markdown txt rst adoc json jsonc json5 yaml yml toml ini cfg conf xml html htm css
  scss sass less vue svelte astro proto graphql gql tf hcl lua php dart ex exs erl hrl hs zig nim jl vim el clj cljs lock
  mod sum gradle properties csv tsv log svg png jpg jpeg gif webp pdf ipynb mk cmake bzl nix patch diff tmpl tpl`.split(/\s+/));

/** With a letter in it: `a.ts`, not `v1.2` or `e.g.`. */
const extension = (name: string) => /^.+\.([A-Za-z0-9_+-]*[A-Za-z][A-Za-z0-9_+-]*)$/.exec(name)?.[1];
const positive = (value: string | undefined) => {
  const number = value === undefined ? undefined : Number(value);
  return number !== undefined && Number.isSafeInteger(number) && number > 0 ? number : undefined;
};

/** Suffixes: `:line`, `:line:col`, `:line-end`, `#Lline`, `#LlineCcol` or `#Lline-Lend`. */
function splitLine(text: string): FileLinkTarget {
  const match = /^(.+?)(?::([1-9]\d*)(?::([1-9]\d*)|-\d+)?|#L([1-9]\d*)(?:C([1-9]\d*))?(?:-L?\d+(?:C\d+)?)?)$/.exec(text);
  if (!match) return { path: text };
  const line = positive(match[2] ?? match[4]);
  const column = positive(match[3] ?? match[5]);
  return { path: match[1], ...line && { line }, ...column && { column } };
}

/**
 * Leading `./` and `../` are allowed, an empty, `.` or `..` name after them is not; no backslash, colon or control
 * character, within the host's lengths. `path` has no line suffix.
 */
function pathShaped(path: string, folder = false): boolean {
  if (!path || bytes(path) > maxPathBytes || /[\\:\p{Cc}]/u.test(path)) return false;
  const names = (path.startsWith('/') ? path.slice(1) : path).split('/');
  if (folder && names.length > 1 && names.at(-1) === '') names.pop();
  let leading = !path.startsWith('/');
  return names.every(name => {
    if (leading && (name === '.' || name === '..')) return true;
    leading = false;
    return name !== '' && name !== '.' && name !== '..' && bytes(name) <= maxNameBytes;
  }) && !['.', '..'].includes(names.at(-1)!);
}

/** `lone`: named without a folder. */
const fileName = (name: string, lone: boolean) => namedFiles.has(name) || dotFiles.has(name) ||
  (lone ? fileExtensions.has(extension(name)?.toLowerCase() ?? '') : extension(name) !== undefined || /^\.[A-Za-z0-9][\w.-]*$/.test(name));

/**
 * A `file:` URL counts only for this machine. Web links, other schemes, in-page anchors and bare words are not files.
 * react-markdown hands the href percent-encoded.
 */
export function fileLinkFromHref(href: string): FileLinkTarget | undefined {
  let text = href.trim();
  if (!text || text.startsWith('#') || text.startsWith('//')) return;
  if (/^file:/i.test(text)) {
    let url: URL;
    try { url = new URL(text); } catch { return; }
    if (url.host && url.host !== 'localhost') return;
    text = `${url.pathname}${url.hash}`;
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(splitLine(text).path)) {
    return; // http:, mailto:, javascript:, a drive letter…
  }
  // Cut before decoding: an encoded `%23` stays part of a file's name.
  const [location, fragment = ''] = text.split(/#(.*)/s, 2);
  let decoded: string;
  try { decoded = decodeURIComponent(location.split('?', 1)[0]); } catch { return; }
  let target = splitLine(decoded);
  // Any other fragment is dropped.
  if (/^L[1-9]/.test(fragment)) target = { ...splitLine(`x#${fragment}`), path: target.path };
  const folder = target.path.endsWith('/');
  if (!pathShaped(target.path, true)) return;
  const name = target.path.replace(/\/$/, '').split('/').at(-1)!;
  const relative = !target.path.startsWith('/');
  if (relative && !folder && !target.path.includes('/') && !fileName(name, false)) return;
  return target;
}

/** Code that holds spaces, a scheme, `~`, `@`, globs or shell characters is code, not a path. */
export function fileLinkFromCode(text: string): FileLinkTarget | undefined {
  if (!text || /[\s*?<>|"'`(){}[\]$;&!%^=,~@#]/u.test(text.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/, ''))) return;
  const target = splitLine(text);
  if (!pathShaped(target.path) || target.path === '/') return;
  const names = target.path.split('/');
  const name = names.at(-1)!;
  const lone = names.filter(item => item && item !== '.' && item !== '..').length === 1 && !target.path.startsWith('/');
  return fileName(name, lone) ? target : undefined;
}

/** Extensions of web pages, not of files a repository holds (a site's `…/fs.html`). */
const pageExtensions = new Set(['html', 'htm', 'xhtml', 'php', 'asp', 'aspx', 'jsp', 'cgi']);
/** A code host's path names before the file: `<owner>/<repo>/(-/)?(blob|raw|blame|src)/<ref>/<file>`. */
const fileViews = new Set(['blob', 'raw', 'blame', 'src']);

/**
 * The path after a code host's `blob/<ref>/` (GitHub, GitLab's `-/blob/`, Gitea, `src/<ref>/` on Bitbucket,
 * raw.githubusercontent.com's `<owner>/<repo>/<ref>/`), else the URL's whole path. Only a file with a source or
 * document extension (or a known name) counts: pages, folders and archives do not. A click looks the path up as a
 * relative one (resolveFileLink).
 */
export function fileLinkFromWebUrl(href: string): FileLinkTarget | undefined {
  let url: URL;
  try { url = new URL(href); } catch { return; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return;
  let names: string[];
  try { names = url.pathname.split('/').filter(Boolean).map(name => decodeURIComponent(name)); } catch { return; }
  const view = names.findIndex((name, index) => index >= 2 && fileViews.has(name));
  if (url.hostname === 'raw.githubusercontent.com') names = names.slice(3);
  else if (view >= 0) names = names.slice(view + 2);
  const path = names.join('/');
  const name = names.at(-1);
  if (!name || !pathShaped(path) || pageExtensions.has(extension(name)?.toLowerCase() ?? '')) return;
  if (!namedFiles.has(name) && !fileExtensions.has(extension(name)?.toLowerCase() ?? '')) return;
  const line = /^#L([1-9]\d*)/.exec(url.hash)?.[1];
  return { path, ...line && { line: Number(line) } };
}

export function fileLinkName({ path, line }: FileLinkTarget): string {
  return `在文件浏览器中打开 ${path}${line ? ` 第 ${line} 行` : ''}`;
}

/** The path's names after its leading `./` and `../`; none for a folder. */
export function searchSuffix(path: string): string | undefined {
  if (path.endsWith('/')) return;
  const names: string[] = [];
  for (const name of path.split('/')) {
    if (!name || name === '.') continue;
    if (name === '..') names.pop();
    else names.push(name);
  }
  return names.length ? names.join('/') : undefined;
}

/** `cwd`: the files panel's root; `root`: its workspace's. */
export type FileLinkPlace = { sessionId: string; cwd: string; root: string };
/** Below the session directory, or below `workspace`'s folder. */
export type FileMatch = { path: string; workspace?: FilesWorkspace };
export type FileSearchResult = { matches: string[]; truncated: boolean } | { error: string };
export type WorkspaceSearchResult = { matches: Required<FileMatch>[]; truncated: boolean } | { error: string };
export type FileLinkOutcome =
  | { kind: 'opened'; path: string; workspace?: FilesWorkspace }
  /** `href`: a www/ file's static page address (wwwAddress). */
  | { kind: 'web'; href: string }
  | { kind: 'choose'; matches: FileMatch[]; truncated: boolean }
  | { kind: 'message'; text: string };
export type FileLinkDeps = {
  open: (request: OpenInFilesRequest) => Promise<OpenInFilesResult>;
  /** Below the session directory. */
  search: (sessionId: string, path: string) => Promise<FileSearchResult>;
  /** An absolute path's workspace, or a relative path in the other workspaces. */
  searchWorkspaces: (sessionId: string, path: string) => Promise<WorkspaceSearchResult>;
  /** It may take a moment. */
  searching?: () => void;
};

/**
 * /files/<root's name>/<the path below www/> (packages/files/src/www.ts), for a path in the www/ folder of the
 * workspace at `root`; undefined elsewhere.
 */
export function wwwAddress(root: string, absolute: string): string | undefined {
  const below = sessionRelativePath(root, absolute);
  if (!('path' in below) || (below.path !== 'www' && !below.path.startsWith('www/'))) return;
  const name = root.replace(/\/+$/, '').split('/').at(-1);
  if (!name) return;
  const rest = below.path.slice(3).replace(/^\//, '');
  return `/files/${[name, ...rest ? rest.split('/') : []].map(encodeURIComponent).join('/')}${rest ? '' : '/'}`;
}

/** A relative path is read from the workspace's root. */
export const ownWwwAddress = (place: FileLinkPlace, path: string) =>
  wwwAddress(place.root, path.startsWith('/') ? path : `${place.root.replace(/\/$/, '')}/${path}`);

const cutShort = (truncated: boolean) => truncated ? '（文件太多，只查找了一部分）' : '';

/**
 * An absolute path opens in the session directory when it lies there, else in the registered workspace holding it. A
 * relative one is tried from the session directory, then from the workspace root, then looked up by its suffix in the
 * session directory and at last in the host's other workspaces.
 * A path in a workspace's www/ is not looked up: it opens as that workspace's static page.
 * A failure that is not about the path (the host, the session) ends the attempt.
 */
export async function resolveFileLink(place: FileLinkPlace, target: FileLinkTarget, deps: FileLinkDeps): Promise<FileLinkOutcome> {
  const { path, line, column } = target;
  const attempt = async ({ path: relative, workspace }: FileMatch): Promise<FileLinkOutcome | undefined> => {
    const result = await deps.open({ sessionId: place.sessionId, path: relative, ...workspace && { workspace },
      ...line && { line }, ...column && { column } });
    if (result.ok) return { kind: 'opened', path: result.path, ...workspace && { workspace } };
    if (result.reason !== 'missing' && result.reason !== 'outside' && result.reason !== 'invalid') {
      return { kind: 'message', text: result.message };
    }
  };
  const nowhere = (truncated = false): FileLinkOutcome => ({ kind: 'message', text: `本主机的工作空间里都找不到 ${path}${cutShort(truncated)}。` });
  const failed = (error: string): FileLinkOutcome => ({ kind: 'message', text: `无法在本主机的工作空间里查找 ${path}：${error}` });
  /** As the host's workspace-search names it; an error becomes the outcome's message. */
  const holder = async (absolute: string): Promise<Required<FileMatch> | FileLinkOutcome | undefined> => {
    const found = await deps.searchWorkspaces(place.sessionId, absolute);
    return 'error' in found ? failed(found.error) : found.matches[0];
  };

  const page = ownWwwAddress(place, path);
  if (page) return { kind: 'web', href: page };
  if (path.startsWith('/')) {
    const relative = sessionRelativePath(place.cwd, path);
    if ('path' in relative) return await attempt(relative) ?? nowhere();
    if (relative.reason === 'invalid') return { kind: 'message', text: `无法识别的文件路径：${path}` };
    const match = await holder(path);
    if (!match) return { kind: 'message', text: `${path} 不在本主机的工作空间里，文件栏只打开工作空间里的文件。` };
    if ('kind' in match) return match;
    const other = wwwAddress(match.workspace.path, path);
    return other ? { kind: 'web', href: other } : await attempt(match) ?? nowhere();
  }

  const tried = new Set<string>();
  const below = place.root !== place.cwd && 'path' in sessionRelativePath(place.root, place.cwd);
  const fromRoot = below ? `${place.root.replace(/\/$/, '')}/${path}` : undefined;
  for (const candidate of fromRoot ? [path, fromRoot] : [path]) {
    const relative = sessionRelativePath(place.cwd, candidate);
    if ('reason' in relative) {
      // The root's reading outside the session directory opens in the workspace (the files panel switches to it).
      const normal = sessionRelativePath('/', candidate);
      if (candidate !== fromRoot || relative.reason !== 'outside' || !('path' in sessionRelativePath(place.root, candidate)) || !('path' in normal)) continue;
      const match = await holder(`/${normal.path}`);
      if (match && 'kind' in match) return match;
      const outcome = match && await attempt(match);
      if (outcome) return outcome;
      continue;
    }
    if (tried.has(relative.path)) continue;
    tried.add(relative.path);
    const outcome = await attempt(relative);
    if (outcome) return outcome;
  }

  const suffix = searchSuffix(path);
  // A folder is not looked up by suffix.
  if (!suffix) return { kind: 'message', text: `工作空间里找不到 ${path}。` };
  deps.searching?.();
  const own = await deps.search(place.sessionId, suffix);
  if ('error' in own) return failed(own.error);
  if (own.matches.length > 1) return { kind: 'choose', matches: own.matches.map(match => ({ path: match })), truncated: own.truncated };
  if (own.matches.length) return await attempt({ path: own.matches[0] }) ?? nowhere();
  const others = await deps.searchWorkspaces(place.sessionId, suffix);
  if ('error' in others) return failed(others.error);
  if (others.matches.length > 1) return { kind: 'choose', matches: others.matches, truncated: others.truncated };
  if (others.matches.length) return await attempt(others.matches[0]) ?? nowhere();
  return nowhere(own.truncated || others.truncated);
}
