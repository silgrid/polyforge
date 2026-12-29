// inputs-reach.mjs REPO INPUTS.TSV
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';

const [repo, table] = process.argv.slice(2);
if (!repo || !table) { console.error('usage: inputs-reach.mjs REPO INPUTS.TSV'); process.exit(2); }
const checks = {
  'test-unit': ['apps/desktop', ['apps/desktop/test/*.test.ts']],
  'test-browser': ['apps/desktop', ['apps/desktop/test/*.spec.ts', 'apps/desktop/playwright.config.ts']],
  'test-e2e-workstation': ['apps/desktop', ['apps/desktop/test/workstation-e2e.mjs']],
  'test-desktop': ['apps/desktop', ['apps/desktop/test/desktop-smoke.mjs']],
  'service-test': ['apps/station', ['apps/station/test/*.test.ts']],
  'bundle-test': ['apps', ['apps/station/bundle/*.test.mjs']],
  'segfetch-test': ['apps', ['apps/site/test/segfetch.test.sh']],
  'site-test': ['apps', ['apps/site/test/build.test.mjs', 'apps/site/test/install-mac.test.sh', 'apps/site/test/smoke.mjs']],
};
const pattern = glob => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
const inputs = new Map();
for (const line of readFileSync(table, 'utf8').split('\n').filter(Boolean)) {
  const [check, glob] = line.split('\t');
  if (!inputs.has(check)) inputs.set(check, { take: [], drop: [] });
  const own = inputs.get(check);
  (glob.startsWith('!') ? own.drop : own.take).push(pattern(glob.replace(/^!/, '')));
}
const isInput = (check, path) => {
  const own = inputs.get(check);
  return !!own && own.take.some(re => re.test(path)) && !own.drop.some(re => re.test(path));
};
const filesOf = glob => {
  const dir = dirname(glob);
  const re = pattern(glob.slice(dir.length + 1));
  return existsSync(join(repo, dir)) ? readdirSync(join(repo, dir), { recursive: true }).filter(name => re.test(name)).map(name => `${dir}/${name}`) : [];
};
const literal = /['"`]((?:\.\.?\/)+[\w@.\-/]*)/g;
const joined = /\b(?:join|resolve)\(\s*(?:here|__dirname|import\.meta\.dirname)((?:\s*,\s*'[^'$\\]*'|\s*,\s*"[^"$\\]*")+)\s*\)/g;
const urlOf = /\bnew URL\(\s*(['"])([^'"$\\]+)\1\s*,\s*import\.meta\.url\s*\)/g;
const named = (text, file, cwd) => [
  ...[...text.matchAll(literal)].map(([, rel]) => [rel, [dirname(file), cwd]]),
  ...[...text.matchAll(joined)].map(([, pieces]) => [`./${[...pieces.matchAll(/'([^']*)'|"([^"]*)"/g)].map(([, a, b]) => a ?? b).join('/')}`, [dirname(file)]]),
  ...[...text.matchAll(urlOf)].map(([, , rel]) => [rel.startsWith('.') ? rel : `./${rel}`, [dirname(file)]]),
];
const misses = [];
const typeChecks = new Set(['typecheck', 'service-typecheck']);
for (const check of inputs.keys()) {
  if (!typeChecks.has(check) && !(check in checks)) misses.push(`${check}: a check of ${table} this guard does not know (add its directory and test files to checks)`);
}
let seen = 0;
for (const [check, [cwd, globs]] of Object.entries(checks)) {
  if (!inputs.has(check)) { misses.push(`${check}: no inputs in ${table}`); continue; }
  const todo = globs.flatMap(filesOf);
  if (!todo.length) misses.push(`${check}: none of its test files exist (${globs.join(' ')})`);
  const done = new Set();
  while (todo.length) {
    const file = todo.pop();
    if (done.has(file)) continue;
    done.add(file);
    for (const [rel, bases] of named(readFileSync(join(repo, file), 'utf8'), file, cwd)) {
      for (const base of bases) {
        const path = normalize(join(base, rel)).replace(/\/$/, '');
        if (path === '.' || path.startsWith('..') || path.split('/').includes('node_modules') || !existsSync(join(repo, path))) continue;
        const directory = statSync(join(repo, path)).isDirectory();
        if (directory && [file, cwd].some(own => own.startsWith(`${path}/`))) continue;
        seen++;
        if (!isInput(check, directory ? `${path}/x` : path)) misses.push(`${check}: ${path}${directory ? '/' : ''} (named in ${file}) is not one of its inputs`);
        if (check === 'test-browser' && path !== file && path.endsWith('.spec.ts')) {
          misses.push(`${check}: ${path} (named in ${file})：spec 被别的文件读到，只跑改过的 spec 会漏`);
        }
        if (!directory && path.startsWith('apps/') && /\.(c|m)?[jt]sx?$/.test(path)) todo.push(path);
      }
    }
  }
}
const unique = [...new Set(misses)];
for (const miss of unique) console.log(miss);
console.log(`inputs-reach: ${seen} relative paths checked under ${relative(process.cwd(), repo) || '.'}, ${unique.length} not an input`);
process.exit(unique.length ? 1 : 0);
