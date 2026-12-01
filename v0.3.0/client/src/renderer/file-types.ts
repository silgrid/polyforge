// How the files panel shows a file, decided by its name only (the host sends text or image bytes, nothing else).
import { codeLanguageForPath } from './code-highlight.ts';
import type { CodeLanguage } from './code-highlight.ts';

export type FileKind = 'markdown' | 'json' | 'image' | 'svg' | 'code' | 'text';
/** The tree's and tabs' monochrome icon for a file. */
export type FileIconName = 'file' | 'markdown' | 'code' | 'json' | 'image' | 'config';

const imageExtensions = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const configExtensions = new Set(['toml', 'yaml', 'yml', 'ini', 'conf', 'cfg', 'env', 'properties', 'lock', 'editorconfig']);
const configNames = new Set(['dockerfile', 'makefile', '.gitignore', '.gitattributes', '.npmrc', '.env', '.editorconfig']);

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

/** The grammar the source of a file is highlighted with, if any. */
export function sourceLanguage(path: string): CodeLanguage | undefined {
  return fileKind(path) === 'svg' ? 'markup' : codeLanguageForPath(path);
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

/** Whole bytes as 「512 B」「1.5 KB」「2.3 MB」 (1024-based, like the host's limits). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const [value, unit] = bytes < 1024 * 1024 ? [bytes / 1024, 'KB'] : [bytes / 1024 / 1024, 'MB'];
  return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))} ${unit}`;
}

/**
 * JSON re-indented by two spaces, token by token, so every literal keeps its original text (a large integer or
 * `1.0` stays as written; JSON.stringify would change them). Undefined when the text is not valid JSON.
 */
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
      // An empty object or array stays on one line.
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
