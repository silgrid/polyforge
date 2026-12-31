import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

const pageFiles: Readonly<Record<string, string>> = {
  msg: 'message.md',
  agent: 'agents.md',
  agents: 'agents.md',
  pages: 'pages.md',
  help: 'help.md',
};

const withoutPage = new Set(['feedback', 'run', 'step', 'aihub']);

const staticTopics = new Set(['agents', 'pages', 'help', 'extensions']);

export function helpPagesDir(): string {
  if (basename(here) === 'bin') return resolve(here, '..', 'station', 'skills', 'polyforge', 'verbs');
  return resolve(here, '../../../..', 'skills/polyforge/verbs');
}

export function isStaticTopic(name: string): boolean {
  return staticTopics.has(name);
}

function pagePath(name: string): string | undefined {
  if (withoutPage.has(name)) return undefined;
  return resolve(helpPagesDir(), pageFiles[name] ?? `${name}.md`);
}

export function hasHelpPage(name: string): boolean {
  const path = pagePath(name);
  return path !== undefined && existsSync(path);
}

export function readHelpPage(name: string): { body: string } | { missing: string } | { none: true } {
  const path = pagePath(name);
  if (path === undefined) return { none: true };
  try {
    return { body: readFileSync(path, 'utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { missing: path };
    throw error;
  }
}
