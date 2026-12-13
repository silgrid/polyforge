import { readFileSync, writeFileSync } from 'node:fs';
import { socketOps } from '../src/ops/socket.ts';

const file = new URL('../../../docs/reference/uds-routes.md', import.meta.url);
const start = '<!-- socket-operations -->';
const end = '<!-- /socket-operations -->';
const section = [start, '', '| Method | Socket path | Allowed principals |', '|---|---|---|',
  ...socketOps.map(({ method, path, allow }) => `| ${method} | \`${path}\` | ${allow.join(', ')} |`), '', end].join('\n');
const source = readFileSync(file, 'utf8');
if (!source.includes(start) || !source.includes(end)) throw new Error('Missing operation markers');
const updated = source.slice(0, source.indexOf(start)) + section + source.slice(source.indexOf(end) + end.length);
if (process.argv.includes('--check')) {
  if (updated !== source) throw new Error('Run node packages/contract/scripts/uds-routes.ts');
} else writeFileSync(file, updated);
