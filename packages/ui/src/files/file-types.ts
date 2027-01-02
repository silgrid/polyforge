import { codeLanguageForPath } from '../kit/code-highlight.ts';

type FileKind = 'markdown' | 'json' | 'image' | 'svg' | 'code' | 'text';
export type FileIconName = 'file' | 'markdown' | 'code' | 'json' | 'image' | 'config';

// Inline: the CSP's img-src refuses an icon set served by URL.
export const fileIconPaths: Record<FileIconName | 'folder', string> = {
  folder: 'M1.8 4h4.4l1.3 1.5h6.7v6.9H1.8z',
  file: 'M3.8 1.8h5.4l3 3v9.4H3.8zM9 1.8v3.2h3.2',
  markdown: 'M1.8 3.8h12.4v8.4H1.8zM4.2 10V6l1.8 2.2L7.8 6v4m3.4-4v4m-1.3-1.3L11.2 10l1.3-1.3',
  code: 'M5.5 4.5 2 8l3.5 3.5m5-7L14 8l-3.5 3.5',
  json: 'M6 2.5c-1.4 0-2 .6-2 1.8v1.8c0 .9-.6 1.5-1.6 1.9 1 .4 1.6 1 1.6 1.9v1.8c0 1.2.6 1.8 2 1.8m4-11c1.4 0 2 .6 2 1.8v1.8c0 .9.6 1.5 1.6 1.9-1 .4-1.6 1-1.6 1.9v1.8c0 1.2-.6 1.8-2 1.8',
  image: 'M1.8 2.8h12.4v10.4H1.8zM1.8 11l3.6-3.6 3 3 2-2 3.8 3.8M10.6 6.3h.01',
  config: 'M2.5 4h11M2.5 8h11M2.5 12h11M5.5 2.5v3M10.5 6.5v3M7 10.5v3',
};

const imageExtensions = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const configExtensions = new Set(['toml', 'yaml', 'yml', 'ini', 'conf', 'cfg', 'env', 'properties', 'lock', 'editorconfig']);
const configNames = new Set(['dockerfile', 'makefile', '.gitignore', '.gitattributes', '.npmrc']);

const extensionOf = (path: string) => {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 || (dot === 0 && name.length > 1) ? name.slice(dot + 1) : '';
};

export function fileKind(path: string): FileKind {
  const extension = extensionOf(path);
  if (extension === 'md' || extension === 'markdown') return 'markdown';
  if (extension === 'json') return 'json';
  if (extension === 'svg') return 'svg';
  if (imageExtensions.has(extension)) return 'image';
  return codeLanguageForPath(path) ? 'code' : 'text';
}

export function fileIcon(path: string): FileIconName {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  const extension = extensionOf(path);
  if (configNames.has(name) || configExtensions.has(extension)) return 'config';
  switch (fileKind(path)) {
    case 'markdown': return 'markdown';
    case 'json': return 'json';
    case 'image': case 'svg': return 'image';
    case 'code': return 'code';
    default: return 'file';
  }
}

/** Token by token: JSON.stringify would change a large integer or `1.0`. */
export function formatJson(text: string): string | undefined {
  try { JSON.parse(text); } catch { return undefined; }
  let out = '';
  let depth = 0;
  const newline = () => `\n${'  '.repeat(depth)}`;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '"') {
      let end = index + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      out += text.slice(index, end + 1);
      index = end;
    } else if (character === '{' || character === '[') {
      let next = index + 1;
      while (/\s/.test(text[next])) next++;
      if (text[next] === (character === '{' ? '}' : ']')) {
        out += character + text[next];
        index = next;
      } else {
        depth++;
        out += character + newline();
      }
    } else if (character === '}' || character === ']') {
      depth--;
      out += newline() + character;
    } else if (character === ',') {
      out += `,${newline()}`;
    } else if (character === ':') {
      out += ': ';
    } else if (!/\s/.test(character)) {
      out += character;
    }
  }
  return out;
}
