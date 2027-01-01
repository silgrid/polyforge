import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

const pageFiles: Readonly<Record<string, string>> = {
  msg: 'message',
  agent: 'agents',
};

const staticTopics = new Set([
  'agents', 'pages', 'help', 'extensions',
  'workflow-format', 'checks-format', 'agent-format', 'onboard', 'visual',
]);

function helpPagesDir(): string {
  if (basename(here) === 'bin') return resolve(here, '..', 'station', 'skills', 'polyforge', 'verbs');
  return resolve(here, '../../../..', 'skills/polyforge/verbs');
}

const pagePath = (name: string): string => resolve(helpPagesDir(), `${pageFiles[name] ?? name}.md`);

export const isStaticTopic = (name: string): boolean => staticTopics.has(name);

export const hasHelpPage = (name: string): boolean => existsSync(pagePath(name));

export const readHelpPage = (name: string): string | undefined => hasHelpPage(name) ? readFileSync(pagePath(name), 'utf8') : undefined;
