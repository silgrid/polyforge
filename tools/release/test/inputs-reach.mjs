// inputs-reach.mjs REPO INPUTS.TSV: the guard of the per-check inputs (lib/verify-items.sh; README「按项复用」). For each
// check that runs tests, every file of the checkout its test files name by a relative path ('../x', './x', in an import,
// a URL, a resolve() or a template's fixed head) or builds from its own directory out of literal pieces
// (join(here, '..', 'x'), resolve(import.meta.dirname, 'x'), new URL('x', import.meta.url); `here` being the file's
// directory, as every test file here defines it) must be one of its inputs; the modules under apps/ they reach are
// followed the same way. A relative path is tried against the file's directory and against the directory the check's
// command runs in (resolve() and readFileSync go by the latter), a built one against the file's directory only; only
// paths that exist count. Not seen: pieces that are not all literals (join(dir, name)), a base other than the file's
// own directory (join(launcherDir, 'x')), a directory the file or the command's directory lies in (the root or a
// parent one, a base for such pieces), node_modules/ (the toolchain fingerprint's). The
// type checks are not here (tsc reads imports only, which the client's and service's src/ globs hold).
// INPUTS.TSV: "<check>\t<glob>" lines, "!<glob>" for one taken out (verify_inputs); every check it names but the two
// type checks must be one of `checks`. Exit 1 with one line per miss.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';

const [repo, table] = process.argv.slice(2);
if (!repo || !table) { console.error('usage: inputs-reach.mjs REPO INPUTS.TSV'); process.exit(2); }
// The check, the directory its command runs in, its test files (the globs its command runs, verify-items.sh).
const checks = {
  'test-unit': ['apps/client', ['apps/client/test/*.test.ts']],
  'test-browser': ['apps/client', ['apps/client/test/*.spec.ts', 'apps/client/playwright.config.ts']],
  'test-e2e-workstation': ['apps/client', ['apps/client/test/workstation-e2e.mjs']],
  'test-desktop': ['apps/client', ['apps/client/test/desktop-smoke.mjs']],
  'test-local': ['apps/client', ['apps/client/test/local-workstation*smoke.mjs']],
  'service-test': ['apps/workstation/service', ['apps/workstation/service/test/*.test.ts',
    'apps/workstation/service/adapters/*.test.ts', 'apps/workstation/service/pi-extensions/test/*.test.ts']],
  'kiri-bundle-test': ['apps', ['apps/workstation/kiri/*.test.mjs', 'apps/workstation/bundle/*.test.mjs']],
  'boot-test': ['apps', ['apps/workstation/boot/*.test.mjs', 'apps/workstation/boot/test/vectors/*.test.mjs']],
  'launcher-test': ['apps', ['apps/workstation/launcher/test/*.test.mjs']],
  'channel-test': ['apps', ['apps/workstation/channel/envelope.test.mjs', 'apps/workstation/channel/test/run-tests.sh']],
  'migrate-test': ['apps', ['apps/workstation/migrate-v02/test/*.test.mjs']],
  'site-test': ['apps', ['apps/site/test/build.test.mjs', 'apps/site/test/install-mac.test.sh', 'apps/site/test/install-linux.test.sh']],
};
// a bash [[ == ]] glob: * spans /, ? one character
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
// the files one test glob names (the glob's * only in its last part)
const filesOf = glob => {
  const dir = dirname(glob);
  const re = pattern(glob.slice(dir.length + 1));
  return existsSync(join(repo, dir)) ? readdirSync(join(repo, dir)).filter(name => re.test(name)).map(name => `${dir}/${name}`) : [];
};
const literal = /['"`]((?:\.\.?\/)+[\w@.\-/]*)/g;
// join(here, 'a', 'b') / resolve(import.meta.dirname, …): the file's directory, then literal pieces only
const joined = /\b(?:join|resolve)\(\s*(?:here|__dirname|import\.meta\.dirname)((?:\s*,\s*'[^'$\\]*'|\s*,\s*"[^"$\\]*")+)\s*\)/g;
const urlOf = /\bnew URL\(\s*(['"])([^'"$\\]+)\1\s*,\s*import\.meta\.url\s*\)/g;
// [relative path, the directories it is tried against]
const named = (text, file, cwd) => [
  ...[...text.matchAll(literal)].map(([, rel]) => [rel, [dirname(file), cwd]]),
  ...[...text.matchAll(joined)].map(([, pieces]) => [`./${[...pieces.matchAll(/'([^']*)'|"([^"]*)"/g)].map(([, a, b]) => a ?? b).join('/')}`, [dirname(file)]]),
  ...[...text.matchAll(urlOf)].map(([, , rel]) => [rel.startsWith('.') ? rel : `./${rel}`, [dirname(file)]]),
];
const misses = [];
// The checks above and the table's (every check of VERIFY_ITEMS) are one set, the type checks aside: a check
// added to verify-items.sh and not here would go unguarded.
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
        if (!directory && path.startsWith('apps/') && /\.(c|m)?[jt]sx?$/.test(path)) todo.push(path);
      }
    }
  }
}
const unique = [...new Set(misses)];
for (const miss of unique) console.log(miss);
console.log(`inputs-reach: ${seen} relative paths checked under ${relative(process.cwd(), repo) || '.'}, ${unique.length} not an input`);
process.exit(unique.length ? 1 : 0);
