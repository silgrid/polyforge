import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { PfError } from '@polyforge/kernel';

/** HOME unset or empty: the account's home from the password database; "" when neither is known. */
export function claudeConfigDir(): string {
  let home = process.env.HOME ?? '';
  if (home === '') {
    try {
      home = userInfo().homedir;
    } catch {
      return '';
    }
    if (home === '') return '';
  }
  return join(home, '.claude');
}

/**
 * null for ccDir "" or an absent file, {} for a file without `env`; a file that is unreadable, is not JSON or whose `env`
 * is not a string map rejects with an error that names the file, never a value from it.
 */
export async function readClaudeSettingsEnv(ccDir: string): Promise<Record<string, string> | null> {
  if (ccDir === '') return null;
  const path = join(ccDir, 'settings.json');
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new PfError('', `the claude settings.json is unreadable (${path}: ${(err as NodeJS.ErrnoException).code})`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    throw new PfError('', `the claude settings.json ${path} does not parse as JSON (offset ${syntaxOffset(err, raw)})`);
  }
  const env = settingsEnvField(doc);
  if (env === undefined) throw new PfError('', `the claude settings.json ${path} does not parse into an \`env\` string map`);
  return env;
}

/**
 * undefined: refused. A top-level null and a missing or null `env` are an empty block; the key matches
 * case-insensitively and the last one wins; a null value is "".
 */
function settingsEnvField(doc: unknown): Record<string, string> | undefined {
  if (doc === null) return {};
  if (typeof doc !== 'object' || Array.isArray(doc)) return undefined;
  let block: unknown = null;
  for (const [key, value] of Object.entries(doc)) if (key.toLowerCase() === 'env') block = value;
  if (block === null) return {};
  if (typeof block !== 'object' || Array.isArray(block)) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(block)) {
    if (value === null) out[name] = '';
    else if (typeof value === 'string') out[name] = value;
    else return undefined;
  }
  return out;
}

/** Approximated from V8's message: the bytes read before the error. */
function syntaxOffset(err: unknown, raw: string): number {
  const m = /position (\d+)/.exec(err instanceof Error ? err.message : '');
  return m ? Number(m[1]) + 1 : Buffer.byteLength(raw);
}
