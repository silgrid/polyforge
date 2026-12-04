// common.ts — the small pieces the config verbs share (polyforge#286 dev.29
// C4; Go: internal/polyforge/cli verbs_config.go emitJSON/orUnset,
// config.go DefaultConfigPath, verbs_config.go readAPIKey).

import { createHash } from 'node:crypto';
import { encodeLine, go } from '@polyforge/pf-core/contract';
import { gotext, HostFileName } from '@polyforge/pf-core/config';
import { isAbsolute, join } from 'node:path';
import type { Writer } from '../../kernel/flag.ts';
import type { Reader } from '../../kernel/context.ts';
import { readOneLine, readSecretLine, termiosOK } from '../../kernel/tty.ts';

/** Go emitJSON: json.Encoder with SetIndent("", "  ") — HTML-escaped, one value, a trailing newline. */
export function emitJSON(o: { stdout: Writer }, v: unknown): void {
  o.stdout.write(encodeLine(go.any, v, { indent: '  ' }));
}

/** Writes text the way Go writes a string: its bytes as they are (a Go string's invalid UTF-8 included). */
export function put(w: Writer, text: string): void {
  w.write(gotext.encodeGoString(text));
}

/** Go orUnset. */
export function orUnset(s: string): string {
  return s === '' ? '<unset>' : s;
}

/** Go hex(sha256(raw)). */
export function sha256Hex(raw: Uint8Array): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** Go DefaultConfigPath over an environment: $XDG_CONFIG_HOME (absolute only) or $HOME/.config, then polyforge/cli.toml. */
export function defaultConfigPathFor(env: Readonly<Record<string, string | undefined>>): string {
  let base = env.XDG_CONFIG_HOME ?? '';
  if (!isAbsolute(base)) {
    const home = env.HOME ?? '';
    if (home === '') return join('polyforge', HostFileName);
    base = join(home, '.config');
  }
  return join(base, 'polyforge', HostFileName);
}

/** Go readAPIKey: stdin only — a no-echo prompt on a terminal, else one line ("\r\n" trimmed). */
export function readAPIKey(stdin: Reader, stderr: Writer): string {
  if (stdin.fd !== undefined) {
    if (termiosOK(stdin.fd)) return readSecretLine(stdin.fd, stderr);
    return readOneLine(stdin.fd);
  }
  const all = stdin.readAll().toString('utf8');
  const nl = all.indexOf('\n');
  return (nl < 0 ? all : all.slice(0, nl + 1)).replace(/[\r\n]+$/, '');
}

const STRERROR: Record<string, string> = {
  EACCES: 'permission denied', EPERM: 'operation not permitted', ENOENT: 'no such file or directory', ENOTDIR: 'not a directory',
  EISDIR: 'is a directory', ELOOP: 'too many levels of symbolic links', ENAMETOOLONG: 'file name too long', EMFILE: 'too many open files',
  EIO: 'input/output error',
};

/** os.ReadFile's error text: `open <path>: <strerror>` (a directory: `read <path>: is a directory`). */
export function readErrorText(path: string, err: unknown): string {
  const code = (err as { code?: string }).code ?? '';
  if (code === 'EISDIR') return `read ${path}: is a directory`;
  return `open ${path}: ${STRERROR[code] ?? (err as Error).message}`;
}
