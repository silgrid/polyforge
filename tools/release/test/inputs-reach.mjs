// inputs-reach.mjs REPO INPUTS.TSV: the guard of the per-check inputs (lib/verify-items.sh; README「按项复用」). For each
// check that runs tests, every file of the checkout its test files name by a relative path ('../x', './x', in an import,
// a URL, a resolve() or a template's fixed head) must be one of its inputs; the modules under apps/ they reach are
// followed the same way. A relative path is tried against the file's directory and against the directory the check's
// command runs in (resolve() and readFileSync go by the latter); only paths that exist count. Not seen: paths built
// from pieces (join(here, '..', 'x')), a directory the file or the command's directory lies in (the root or a parent
// one, a base for such pieces), node_modules/ (the toolchain fingerprint's). The
// type checks are not here (tsc reads imports only, which the client's and service's src/ globs hold).
// INPUTS.TSV: "<check>\t<glob>" lines, "!<glob>" for one taken out (verify_inputs). Exit 1 with one line per miss.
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
  'site-test': ['apps', ['apps/site/test/build.test.mjs', 'apps/site/test/install-mac.test.sh']],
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
const misses = [];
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
    for (const [, rel] of readFileSync(join(repo, file), 'utf8').matchAll(literal)) {
      for (const base of [dirname(file), cwd]) {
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
