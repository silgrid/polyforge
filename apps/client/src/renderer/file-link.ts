// A reply's file paths (polyforge#286 dev.29 FILELINK): which of its Markdown links and inline code name a file, and how a
// click finds that file before the files panel opens it (open-in-files.ts). As pi-web's MarkdownBody, a link whose href is
// a local path opens in the app rather than a new tab; unlike it, inline code that reads as a path is a link too (owner
// 2026-12-04: the paths a reply names should open), and the line a path carries (`:12`, `:12:3`, `#L12`) is kept. Plain
// text is never scanned for paths. Nothing here asks the host while a reply renders: a path is found on its click.
import { sessionRelativePath } from './open-in-files.ts';
import type { OpenInFilesRequest, OpenInFilesResult } from './open-in-files.ts';

export type FileLinkTarget = { path: string; line?: number; column?: number };

// The host's limits on a path (workstation/service/files.ts).
const maxPathBytes = 4_096;
const maxNameBytes = 255;
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** Files without an extension a reply names by name alone. */
const namedFiles = new Set(['Makefile', 'GNUmakefile', 'Dockerfile', 'Containerfile', 'Caddyfile', 'Justfile', 'Procfile',
  'Gemfile', 'Rakefile', 'Vagrantfile', 'Jenkinsfile', 'LICENSE', 'NOTICE', 'README', 'CHANGELOG', 'AUTHORS', 'CODEOWNERS']);
/** Dot files a reply names by name alone. */
const dotFiles = new Set(['.gitignore', '.gitattributes', '.gitmodules', '.dockerignore', '.editorconfig', '.env', '.npmrc',
  '.nvmrc', '.prettierrc', '.eslintrc', '.bashrc', '.zshrc', '.profile', '.tool-versions']);
/**
 * Extensions that make a lone name in inline code a file (`routing_host.rs`); a lone `name.word` is too often code
 * (`JSON.parse`, `process.env`). A name under a folder (`lib/foo.bar`) needs only some extension.
 */
const fileExtensions = new Set(`rs go ts tsx js jsx mjs cjs mts cts py pyi rb java kt kts swift c h cc cpp cxx hpp hh cs
  scala sh bash zsh fish ps1 sql md mdx markdown txt rst adoc json jsonc json5 yaml yml toml ini cfg conf xml html htm css
  scss sass less vue svelte astro proto graphql gql tf hcl lua php dart ex exs erl hrl hs zig nim jl vim el clj cljs lock
  mod sum gradle properties csv tsv log svg png jpg jpeg gif webp pdf ipynb mk cmake bzl nix patch diff tmpl tpl`.split(/\s+/));

/** A name with an extension that has a letter (`a.ts`, not `v1.2` or `e.g.`). */
const extension = (name: string) => /^.+\.([A-Za-z0-9_+-]*[A-Za-z][A-Za-z0-9_+-]*)$/.exec(name)?.[1];
const positive = (value: string | undefined) => {
  const number = value === undefined ? undefined : Number(value);
  return number !== undefined && Number.isSafeInteger(number) && number > 0 ? number : undefined;
};

/** Splits a trailing `:line`, `:line:col`, `:line-end`, `#Lline`, `#LlineCcol` or `#Lline-Lend` off `text`. */
function splitLine(text: string): FileLinkTarget {
  const match = /^(.+?)(?::([1-9]\d*)(?::([1-9]\d*)|-\d+)?|#L([1-9]\d*)(?:C([1-9]\d*))?(?:-L?\d+(?:C\d+)?)?)$/.exec(text);
  if (!match) return { path: text };
  const line = positive(match[2] ?? match[4]);
  const column = positive(match[3] ?? match[5]);
  return { path: match[1], ...line && { line }, ...column && { column } };
}

/**
 * Whether `path` (no line) is shaped as a file path at all: `/`-separated names, a leading `/` or leading `./` and `../`,
 * no empty, `.` or `..` name after them, no backslash, colon or control character, within the host's lengths.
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

/** A file's name, as a link or code shows one: an extension, or a known name or dot file. */
const fileName = (name: string, lone: boolean) => namedFiles.has(name) || dotFiles.has(name) ||
  (lone ? fileExtensions.has(extension(name)?.toLowerCase() ?? '') : extension(name) !== undefined || /^\.[A-Za-z0-9][\w.-]*$/.test(name));

/**
 * The file a Markdown link's href names: a relative path (with a `/`, a `./` or `../`, or a file's name), an absolute one,
 * or a `file:` URL of this machine; the line from a `#L12` fragment or a `:12` suffix. Web links, other schemes, in-page
 * anchors and bare words are not files. react-markdown hands the href percent-encoded.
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
  // The fragment and query are cut before decoding: an encoded `%23` stays part of a file's name.
  const [location, fragment = ''] = text.split(/#(.*)/s, 2);
  let decoded: string;
  try { decoded = decodeURIComponent(location.split('?', 1)[0]); } catch { return; }
  let target = splitLine(decoded);
  // A `#L12` fragment is the line; any other fragment is dropped.
  if (/^L[1-9]/.test(fragment)) target = { ...splitLine(`x#${fragment}`), path: target.path };
  const folder = target.path.endsWith('/');
  if (!pathShaped(target.path, true)) return;
  const name = target.path.replace(/\/$/, '').split('/').at(-1)!;
  const relative = !target.path.startsWith('/');
  if (relative && !folder && !target.path.includes('/') && !fileName(name, false)) return;
  return target;
}

/**
 * The file a span of inline code names: a path whose last name is a file's (an extension, or a known name such as
 * Makefile or .gitignore; a lone name needs a known source or document extension), with an optional line. Code that
 * holds spaces, a scheme, `~`, `@`, globs or shell characters is code, not a path.
 */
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
 * The file a web link names when it points into a repository (owner 2026-12-04: a reply that links a source file on a
 * code host): its path after a code host's `blob/<ref>/` (GitHub, GitLab's `-/blob/`, Gitea, `src/<ref>/` on Bitbucket,
 * raw.githubusercontent.com's `<owner>/<repo>/<ref>/`), else the URL's whole path, and its `#L12` line. Only a file with a
 * source or document extension (or a known name such as Makefile) counts: pages, folders and archives do not. The
 * workspace is not asked here; a click looks the path up as a relative one (resolveFileLink).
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

/** The link's accessible name and tooltip. */
export function fileLinkName({ path, line }: FileLinkTarget): string {
  return `在文件浏览器中打开 ${path}${line ? ` 第 ${line} 行` : ''}`;
}

/** What the host's search looks for: the path's names after its leading `./` and `../`; none for a folder. */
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

/** The session a reply belongs to: its directory (the files panel's root) and its workspace's root. */
export type FileLinkPlace = { sessionId: string; cwd: string; root: string };
export type FileSearchResult = { matches: string[]; truncated: boolean } | { error: string };
export type FileLinkOutcome =
  | { kind: 'opened'; path: string }
  | { kind: 'choose'; matches: string[]; truncated: boolean }
  | { kind: 'message'; text: string };
export type FileLinkDeps = {
  open: (request: OpenInFilesRequest) => Promise<OpenInFilesResult>;
  /** The host's file-search route below the session directory. */
  search: (sessionId: string, path: string) => Promise<FileSearchResult>;
  /** The search starts (it may take a moment). */
  searching?: () => void;
};

/**
 * A miss, said as such. `above`: the path read from the workspace root, outside the session directory — the files panel
 * reads only the session directory (open-in-files.ts), so that reading is named rather than looked up.
 */
const notFound = (path: string, truncated = false, above?: string) => {
  const cut = truncated ? '（文件太多，只查找了一部分）' : '';
  return above ? `会话目录里找不到 ${path}${cut}；工作空间根下的 ${above} 在会话目录之外，文件栏只能打开会话目录里的文件。`
    : `工作空间里找不到 ${path}${cut}。`;
};

/**
 * What a click on a file link does. An absolute path opens only inside the session directory. A relative one is tried
 * from the session directory, then from the workspace root (when the session runs below it), and else looked up by its
 * suffix in the session directory: one match opens, several are offered, none is said. A failure that is not about the
 * path (the host, the session) is said in the files panel's words and ends the attempt.
 */
export async function resolveFileLink(place: FileLinkPlace, target: FileLinkTarget, deps: FileLinkDeps): Promise<FileLinkOutcome> {
  const { path, line, column } = target;
  const request = (relative: string): OpenInFilesRequest =>
    ({ sessionId: place.sessionId, path: relative, ...line && { line }, ...column && { column } });
  const attempt = async (relative: string): Promise<FileLinkOutcome | undefined> => {
    const result = await deps.open(request(relative));
    if (result.ok) return { kind: 'opened', path: result.path };
    if (result.reason !== 'missing' && result.reason !== 'outside' && result.reason !== 'invalid') {
      return { kind: 'message', text: result.message };
    }
  };

  if (path.startsWith('/')) {
    const relative = sessionRelativePath(place.cwd, path);
    if ('reason' in relative) {
      if (relative.reason === 'invalid') return { kind: 'message', text: `无法识别的文件路径：${path}` };
      return { kind: 'message', text: 'path' in sessionRelativePath(place.root, path)
        ? `${path} 不在会话目录内，文件栏只能打开会话目录里的文件。` : `${path} 不在工作空间内，未打开。` };
    }
    return await attempt(relative.path) ?? { kind: 'message', text: notFound(path) };
  }

  const tried = new Set<string>();
  const below = place.root !== place.cwd && 'path' in sessionRelativePath(place.root, place.cwd);
  const fromRoot = below ? `${place.root.replace(/\/$/, '')}/${path}` : undefined;
  // The workspace root's reading when it lies outside the session directory, for the miss's words.
  let above: string | undefined;
  for (const candidate of fromRoot ? [path, fromRoot] : [path]) {
    const relative = sessionRelativePath(place.cwd, candidate);
    if ('reason' in relative) {
      const normal = sessionRelativePath('/', candidate);
      if (candidate === fromRoot && relative.reason === 'outside' && 'path' in sessionRelativePath(place.root, candidate) && 'path' in normal) {
        above = `/${normal.path}`;
      }
      continue;
    }
    if (tried.has(relative.path)) continue;
    tried.add(relative.path);
    const outcome = await attempt(relative.path);
    if (outcome) return outcome;
  }

  const suffix = searchSuffix(path);
  if (!suffix) return { kind: 'message', text: notFound(path, false, above) };
  deps.searching?.();
  const found = await deps.search(place.sessionId, suffix);
  if ('error' in found) return { kind: 'message', text: `无法在工作空间里查找 ${path}：${found.error}` };
  if (!found.matches.length) return { kind: 'message', text: notFound(path, found.truncated, above) };
  if (found.matches.length > 1) return { kind: 'choose', matches: found.matches, truncated: found.truncated };
  return await attempt(found.matches[0]) ?? { kind: 'message', text: notFound(path, false, above) };
}
