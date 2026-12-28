import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, lines, read, rules } from '../../archlint/map.mjs';

const { GATE_OUT, GATE_ITEMS, GATE_REUSE, GATE_RECORDS, GATE_TOOLS } = process.env;
const [shell, runner] = process.argv.slice(2);
const root = path => path.split('/').slice(0, 2).join('/');
const item = path => `unit-${path.split('/')[1]}`;

// Every module of a workspace counts: ui has several.
const deps = new Map();
for (const [name, { prefix, layer, allowed }] of rules) {
  const edges = new Set();
  for (const [other, rule] of rules) {
    if ((layer > 0 && rule.layer === 0) || allowed.includes('*') || allowed.includes(other) ||
        allowed.includes(`${other}/model`) || (allowed.includes('ui-*') && other.startsWith('ui-'))) edges.add(other);
  }
  deps.set(name, edges);
}

// An unknown workspace may read any package; a shared fixture or runner outside packages affects every item.
const byRoot = new Map();
for (const [name, { prefix }] of rules) {
  const dir = root(prefix);
  if (!byRoot.has(dir)) byRoot.set(dir, []);
  byRoot.get(dir).push(name);
}
const tree = git('ls-tree', '-r', '-z', 'HEAD').split('\0').filter(Boolean);
// Every workspace with a test:unit but the two whose units G8.verify runs.
const workspaces = tree.map(entry => /\t((?:apps|packages)\/[^/]+)\/package\.json$/.exec(entry)?.[1])
  .filter(ws => ws && !['apps/desktop', 'apps/station'].includes(ws) && JSON.parse(read(`${ws}/package.json`)).scripts?.['test:unit']);
const contract = 'packages/contract';
const reach = `${contract}/test/reach.test.ts`;
const hasReach = existsSync(reach);
function fingerprint(workspace) {
  const modules = new Set(byRoot.get(workspace));
  for (const name of modules) for (const dep of deps.get(name)) modules.add(dep);
  const roots = new Set([...modules].map(name => root(rules.get(name).prefix)));
  const hash = createHash('sha256').update(GATE_TOOLS);
  for (const entry of tree) {
    const path = entry.slice(entry.indexOf('\t') + 1);
    // reach.test.ts lists the routes across every package's sources, not only what contract imports.
    const route = workspace === contract && hasReach && /^packages\/[^/]+\/src\/.*\.ts$/.test(path);
    if (!route && roots.size && path.startsWith('packages/') && byRoot.has(root(path)) && !roots.has(root(path))) continue;
    hash.update('\0').update(entry);
  }
  return hash.digest('hex');
}

const hashes = new Map(workspaces.map(ws => [item(ws), fingerprint(ws)]));
const results = new Map();
if (GATE_REUSE === '1' && existsSync(GATE_RECORDS)) {
  const records = readdirSync(GATE_RECORDS).filter(file => file.endsWith('.txt')).map(file => {
    const path = join(GATE_RECORDS, file);
    const text = read(path);
    return { path, text, date: /^recorded\t(.+)$/m.exec(text)?.[1] ?? '' };
  });
  for (const { path, text } of records.sort((a, b) => b.date.localeCompare(a.date))) {
    for (const row of lines(text)) {
      const [kind, key, rc, log, from, hash] = row.split('\t');
      const name = key?.slice(3);
      if (kind === 'item' && key.startsWith('G8.') && rc === '0' && from !== 'flaky' && hash && hashes.get(name) === hash && !results.has(name)) {
        results.set(name, [rc, log, path]);
      }
    }
    if (results.size === hashes.size) break;
  }
}

const todo = workspaces.filter(ws => !results.has(item(ws)));
if (todo.length) {
  const out = join(GATE_OUT, 'units');
  const run = spawnSync(shell, [runner, ...todo], { stdio: 'inherit', env: { ...process.env, TEST_UNIT_OUTPUT: out } });
  if (run.error) throw run.error;
  for (const row of lines(read(join(out, 'results')))) {
    const [ws, rc] = row.split(' ');
    results.set(item(ws), [rc, join(out, `${ws.replaceAll('/', '_')}.log`), 'run']);
  }
  if (run.status !== 0 && !(run.status === 1 && todo.some(ws => results.get(item(ws))?.[0] !== '0'))) process.exitCode = 1;
}
const rows = [...hashes].map(([name, hash]) => {
  const result = results.get(name);
  if (!result) throw Error(`missing result: ${name}`);
  console.log(name, result[0], result[2]);
  return [name, ...result, hash].join('\t') + '\n';
});
writeFileSync(GATE_ITEMS, rows.join(''));
