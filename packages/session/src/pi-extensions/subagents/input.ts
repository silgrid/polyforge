import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync, constants } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/**
 * `Agent{input_files}` (PROTOCOL.md §11.2), adapted from an MIT source (../SOURCE.md). The files go in front of the child's
 * first prompt, so the subagent need not read them itself. Each path must resolve, links followed, to a regular UTF-8 text
 * file inside the parent session's cwd. A child model with a small context window lowers the size limit to a tenth of it,
 * at about four characters a token, as Pi estimates.
 */

export const MAX_INPUT_FILES = 8;
export const MAX_INPUT_BYTES = 512 * 1024;
const CHARS_PER_TOKEN = 4;
const CONTEXT_WINDOW_SHARE = 10;

export interface InputFile {
  /** Relative to the parent's cwd, with `/`. */
  path: string;
  content: string;
}

export interface InputLimits {
  maxBytes?: number;
  /** Set when its window set `maxBytes`: the refusal names it. */
  model?: string;
}

/** The flat limit when the window is unknown or large. */
export function inputLimits(model: { provider?: string; id?: string; contextWindow?: unknown } | undefined): InputLimits {
  const window = model?.contextWindow;
  if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0) return {};
  const maxBytes = Math.floor((window * CHARS_PER_TOKEN) / CONTEXT_WINDOW_SHARE);
  return maxBytes < MAX_INPUT_BYTES ? { maxBytes, model: `${model?.provider ?? '?'}/${model?.id ?? '?'}` } : {};
}

/** The shape only: {@link loadInputFiles} reads the paths. */
export function parseInputFiles(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('Agent: input_files must be a list of file paths');
  if (value.length > MAX_INPUT_FILES) throw new Error(`Agent: input_files accepts at most ${MAX_INPUT_FILES} files`);
  const paths = value.map(item => (item as string).trim());
  if (paths.some(path => !path || path.length > 4096 || path.includes('\0'))) throw new Error('Agent: input_files paths must be non-empty file paths');
  return paths.length ? paths : undefined;
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

const kib = (bytes: number) => bytes < 1024 ? `${bytes}-byte` : `${Math.floor(bytes / 1024)} KiB`;

/** Throws an Error whose message is for the model. */
export function loadInputFiles(cwd: string, paths: readonly string[], limits: InputLimits = {}): InputFile[] {
  const maxBytes = limits.maxBytes ?? MAX_INPUT_BYTES;
  if (paths.length > MAX_INPUT_FILES) throw new Error(`Agent: input_files accepts at most ${MAX_INPUT_FILES} files`);
  const root = realpathSync(cwd);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const seen = new Set<string>();
  const files: InputFile[] = [];
  let total = 0;
  const tooLarge = () => new Error(`Agent: input_files exceed the ${kib(maxBytes)} total limit${limits.model ? ` for ${limits.model}, about a tenth of its context window` : ''}. Pass fewer or smaller files, or name the paths in the prompt so the subagent reads what it needs.`);
  for (const requested of paths) {
    let file: string;
    try {
      file = realpathSync(resolve(root, requested));
    } catch {
      throw new Error(`Agent: input file does not exist: ${requested}`);
    }
    if (!within(root, file)) throw new Error(`Agent: input file is outside the session's directory: ${requested}`);
    if (!statSync(file).isFile()) throw new Error(`Agent: input path is not a regular file: ${requested}`);
    if (seen.has(file)) continue;
    seen.add(file);
    // Opened without blocking (a file swapped for a FIFO) and checked again once open.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    let buffer: Buffer;
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) throw new Error(`Agent: input path is not a regular file: ${requested}`);
      if (total + info.size > maxBytes) throw tooLarge();
      buffer = Buffer.alloc(info.size);
      let read = 0;
      while (read < buffer.length) {
        const got = readSync(fd, buffer, read, buffer.length - read, read);
        if (got === 0) break;
        read += got;
      }
      buffer = buffer.subarray(0, read);
    } finally {
      closeSync(fd);
    }
    total += buffer.length;
    if (total > maxBytes) throw tooLarge();
    let content: string;
    try {
      content = decoder.decode(buffer);
    } catch {
      throw new Error(`Agent: input file is not UTF-8 text (binary files are refused): ${requested}`);
    }
    if (content.includes('\0')) throw new Error(`Agent: input file is not UTF-8 text (binary files are refused): ${requested}`);
    files.push({ path: relative(root, file).split(sep).join('/'), content });
  }
  return files;
}

export function withInputFiles(task: string, files: readonly InputFile[]): string {
  if (!files.length) return task;
  const documents = files.map(file => `<document path=${JSON.stringify(file.path)}>\n${file.content}\n</document>`).join('\n\n');
  return `The parent session attached these files (from its directory) for you:\n<documents>\n${documents}\n</documents>\n\n${task}`;
}
