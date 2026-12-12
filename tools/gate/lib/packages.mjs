import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, lines, read, rules } from '../../archmove/map.mjs';

const { GATE_OUT, GATE_ITEMS, GATE_REUSE, GATE_RECORDS, GATE_TOOLS } = process.env;
const [shell, runner, ...workspaces] = process.argv.slice(2);
const root = path => path.split('/').slice(0, 2).join('/');
const item = path => `unit-${path.split('/')[1]}`;

// Include all modules of a workspace (ui in particular) and any outstanding edges outside the allowed graph.
const deps = new Map();
for (const [name, { prefix, layer, allowed }] of rules) {
  const edges = new Set();
  for (const [other, rule] of rules) {
    if ((layer > 0 && rule.layer === 0) || allowed.includes('*') || allowed.includes(other) ||
        allowed.includes(`${other}/model`) || (allowed.includes('ui-*') && other.startsWith('ui-'))) edges.add(other);
  }
  deps.set(name, edges);
}
const pending = '.polyforge/arch-pending.tsv';
if (existsSync(pending)) {
  for (const row of lines(read(pending))) {
    const [kind, from, , to] = row.split('\t');
    if (kind === 'edge' && rules.has(to)) deps.get(from)?.add(to);
  }
}

// Unknown workspaces can still read any package. Shared fixtures and runners outside packages affect every item.
const byRoot = new Map();
for (const [name, { prefix }] of rules) {
  const dir = root(prefix);
  if (!byRoot.has(dir)) byRoot.set(dir, []);
  byRoot.get(dir).push(name);
}
const tree = git('ls-tree', '-r', '-z', 'HEAD').split('\0').filter(Boolean);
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
    // Reach enumerates routes across package sources, not just imports of contract.
    const route = workspace === contract && hasReach && /^packages\/[^/]+\/src\/.*\.ts$/.test(path);
    if (!route && roots.size && path.startsWith('packages/') && byRoot.has(root(path)) && !roots.has(root(path))) continue;
    hash.update('\0').update(entry);
  }
  return hash.digest('hex');
}

const hashes = new Map(workspaces.map(ws => [item(ws), fingerprint(ws)]));
const standalone = hasReach && !existsSync(`${contract}/package.json`);
if (standalone) hashes.set(item(contract), fingerprint(contract));
const results = new Map();
if (GATE_REUSE === '1' && existsSync(GATE_RECORDS)) {
  const records = readdirSync(GATE_RECORDS).filter(file => file.endsWith('.txt')).map(file => {
    const path = join(GATE_RECORDS, file);
    const text = read(path);
    return { path, text, date: /^recorded\t(.+)$/m.exec(text)?.[1] ?? '' };
  });
  for (const { path, text } of records.sort((a, b) => b.date.localeCompare(a.date))) {
    for (const row of lines(text)) {
      const [kind, key, rc, log, , hash] = row.split('\t');
      const name = key?.slice(3);
      if (kind === 'item' && key.startsWith('G8.') && rc === '0' && hash && hashes.get(name) === hash && !results.has(name)) {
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
if (standalone && !results.has(item(contract))) {
  const log = join(GATE_OUT, 'G8.unit-contract.log');
  const fd = openSync(log, 'w');
  const { status } = spawnSync(process.execPath, ['--test', reach], { stdio: ['ignore', fd, fd] });
  closeSync(fd);
  results.set(item(contract), [String(status ?? 1), log, 'run']);
}
const rows = [...hashes].map(([name, hash]) => {
  const result = results.get(name);
  if (!result) throw Error(`missing result: ${name}`);
  console.log(name, result[0], result[2]);
  return [name, ...result, hash].join('\t') + '\n';
});
writeFileSync(GATE_ITEMS, rows.join(''));
