// repos.ts — the two spellings of a project's task-repo inventory on
// `pf projects patch` (polyforge#286 dev.29 C3). Both are an explicit full
// replacement of AIHub projects.repos ({name, url, description?}):
//   --repos name=url[,name=url...]   Go's (cli.go parseRepoRefs), unchanged:
//                                    it has no spelling for a description,
//                                    so a write through it drops them;
//   --repos-json <json|@file|->      owner, dev.30 (not in Go):
//                                    a JSON array of {name, url, description?}
//                                    objects, descriptions kept.

import { readFileSync } from 'node:fs';
import { getSystemErrorMessage } from 'node:util';
import { trimSpace, type api } from '@polyforge/contract/host';
import { type Reader } from '../../kernel/index.ts';
import { diagnosticString as goQuote, errorText } from '@polyforge/kernel';

export function readFileError(path: string, cause: unknown): Error {
  const { errno, syscall, code } = cause as NodeJS.ErrnoException;
  const op = code === 'EISDIR' || syscall === 'read' ? 'read' : 'open';
  const detail = code === 'EISDIR' ? 'is a directory' : errno && errno < 0 ? getSystemErrorMessage(errno) : errorText(cause);
  return new Error(`${op} ${path}: ${detail}`, { cause });
}

/**
 * Go parseRepoRefs: "name=url[,name=url...]" → the wire's list. An empty
 * string answers [] (the explicit clear); a malformed entry is an error,
 * never a silent drop. Each name and url is trimmed.
 */
export function parseRepoRefs(s: string): api.ProjectRepo[] {
  const out: api.ProjectRepo[] = [];
  s = trimSpace(s);
  if (s === '') return out;
  for (let pair of s.split(',')) {
    pair = trimSpace(pair);
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    const name = trimSpace(eq >= 0 ? pair.slice(0, eq) : pair);
    const url = eq >= 0 ? trimSpace(pair.slice(eq + 1)) : '';
    if (eq < 0 || name === '' || url === '') throw new Error(`-repos entry ${goQuote(pair)} must be name=url`);
    out.push({ name, url });
  }
  return out;
}

/** Go os.ReadFile's error text: "open <path>: <strerror>". */
function readFileText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    throw new Error(readFileError(path, e).message, { cause: e });
  }
}

const shape = '{"name","url","description"}';
const keys = new Set(['name', 'url', 'description']);

/**
 * --repos-json's value: "-" reads all stdin, "@path" a file, anything else
 * is the JSON itself. The document is an array of {name, url, description?}
 * objects ([] clears): name and url non-blank strings, trimmed as --repos
 * trims them; description a string, kept as written ("" = none); any other
 * key is refused, so a typo never drops a field silently. Errors carry the
 * verb's prefix.
 */
export function parseReposJSON(value: string, stdin: Reader): api.ProjectRepo[] {
  const fail = (msg: string): Error => new Error(`projects patch: ${msg}`);
  let text: string;
  if (value === '-') text = stdin.readAll().toString('utf8');
  else if (value.startsWith('@')) {
    try {
      text = readFileText(value.slice(1));
    } catch (e) {
      throw fail(`--repos-json: ${(e as Error).message}`);
    }
  } else text = value;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw fail(`--repos-json is not valid JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(doc)) throw fail(`--repos-json must be a JSON array of ${shape} objects`);
  return doc.map((el: unknown, i) => {
    const n = i + 1;
    if (el === null || typeof el !== 'object' || Array.isArray(el)) throw fail(`--repos-json entry ${n}: want an object ${shape}`);
    const o = el as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!keys.has(k)) throw fail(`--repos-json entry ${n}: unknown key ${goQuote(k)} (want name, url, description)`);
    const name = typeof o.name === 'string' ? trimSpace(o.name) : '';
    const url = typeof o.url === 'string' ? trimSpace(o.url) : '';
    if (name === '' || url === '') throw fail(`--repos-json entry ${n}: name and url are required (non-blank strings)`);
    if (o.description !== undefined && typeof o.description !== 'string') throw fail(`--repos-json entry ${n}: description must be a string`);
    return { name, url, ...(o.description ? { description: o.description } : {}) };
  });
}
