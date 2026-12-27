#!/usr/bin/env node
// repeat.mjs BASE: runs the tests the change BASE..HEAD adds or edits (select.mjs), and only those, over and over on a
// busy machine, so a test that passes most of the time is red in the work item that wrote it. Every test runs once
// first, in a round capped at 10 minutes (installing, compiling and building the page aside); that time counts towards
// the 120 seconds of running tests, and the time left tops every test up to 10 runs and takes it on towards 50. A
// first round that uses the 120 seconds leaves no repeat rounds. It then says how often each one ran. One red run
// stops it, exit 1, that run's whole output printed. A test that finishes no run, in one of its Playwright projects even,
// is red too, listed by name after the counts table.
//
// Playwright specs run by --repeat-each, Node test files by name with their workspace's own test:unit flags, ./test's
// acceptance tests by test/e2e-parallel.sh (E2E_RUN), the root module's other Go tests by go test -count.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { git, select } from './select.mjs';

const cpus = availableParallelism();
const reporter = fileURLToPath(new URL('playwright-reporter.mjs', import.meta.url));
const running = new Set();
const stop = (child, signal) => { try { process.kill(-child.pid, signal); } catch { /* it has ended */ } };

// run: one command in a process group of its own, its output kept; ends the group after `seconds`, counted from the
// moment `started` answers. { code, output, before, killed, used }: used is in seconds, from the same moment; a stopped
// run has the time of the stop in killed and what it had printed by then in before, as a test may fail of the stop.
async function run(command, args, { cwd, env = {}, seconds = Infinity, started = () => Date.now(), signal = 'SIGTERM' }) {
  const child = spawn(command, args, {
    cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    // a caller's own test run must not make this one a part of it
    env: { ...process.env, GOWORK: 'off', NODE_ENV: undefined, NODE_TEST_CONTEXT: undefined, ...env },
  });
  running.add(child);
  let output = '', before = '', began, killed = 0, force;
  const keep = data => { output += data; };
  child.stdout.setEncoding('utf8').on('data', keep);
  child.stderr.setEncoding('utf8').on('data', keep);
  const clock = setInterval(() => {
    began ??= started();
    if (!began || killed || Date.now() - began < seconds * 1000) return;
    killed = Date.now();
    before = output;
    stop(child, signal);
    force = setTimeout(stop, 10_000, child, 'SIGKILL');
  }, 100);
  began = started();
  const closed = new Promise(resolve => child.on('close', resolve));
  const code = await new Promise(resolve => {
    child.on('error', error => { output += error; resolve(-1); });
    child.on('exit', resolve);
  });
  began ??= started();
  const used = began ? (Date.now() - began) / 1000 : 0;
  clearInterval(clock);
  clearTimeout(force);
  // what the command left running holds its output open
  stop(child, 'SIGKILL');
  running.delete(child);
  await Promise.race([closed, sleep(2_000, undefined, { ref: false })]);
  return { code, output, before, killed, used };
}

// Every test is counted as "<path>:<line> <name>".
const key = (path, { line, name }) => `${path}:${line} ${name}`;
const count = (counts, name) => counts.set(name, (counts.get(name) ?? 0) + 1);

// Each kind of test: more(times, seconds) runs its tests up to `times` more, for at most `seconds`, and answers the
// seconds it used and the output of a red run.

function browser(root, files, counts, scratch) {
  let dir = dirname(files[0].path);
  while (dir !== '.' && !existsSync(join(root, dir, 'playwright.config.ts'))) dir = dirname(dir);
  const events = join(scratch, 'playwright');
  return async (times, seconds) => {
    rmSync(events, { force: true });
    const read = () => existsSync(events) ? readFileSync(events, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    const done = await run(process.execPath, [join(root, 'node_modules/@playwright/test/cli.js'), 'test',
      ...files.flatMap(({ path, tests }) => tests.map(t => `${relative(dir, path)}:${t.line}`)),
      `--repeat-each=${times}`, '--max-failures=1', `--reporter=list,${reporter}`], {
      cwd: join(root, dir), seconds, signal: 'SIGINT', started: () => read().find(event => event.start)?.start,
      // the config takes its workers from the load, which this run makes high
      env: { REPEAT_TESTS_EVENTS: events, CLIENT_BROWSER_WORKERS: process.env.CLIENT_BROWSER_WORKERS || String(Math.max(1, Math.min(8, cpus >> 2))) },
    });
    const all = read();
    for (const name of all.flatMap(event => event.planned ?? [])) counts.set(join(dir, name), counts.get(join(dir, name)) ?? 0);
    const ended = all.filter(event => event.name && (!done.killed || event.at <= done.killed));
    for (const { name } of ended) count(counts, join(dir, name));
    return { used: done.used, red: ended.some(event => !event.ok) || (done.code !== 0 && !done.killed) ? done.output : undefined };
  };
}

// rounds: `once(seconds)` runs every test once; another round starts only while one as long as the last still fits.
const rounds = once => async (times, seconds) => {
  let used = 0;
  for (let i = 0, last = 0; i < times && used < seconds && used + last <= seconds; i++) {
    const round = await once(seconds - used);
    used += last = round.used;
    if (round.red !== undefined || round.killed) return { used, red: round.red };
  }
  return { used };
};

function node(root, files, counts) {
  const runs = files.map(({ path, tests }) => {
    // the workspace the file belongs to; a package.json without test:unit only says how its folder's modules load
    const unit = at => existsSync(join(root, at, 'package.json')) ? JSON.parse(readFileSync(join(root, at, 'package.json'), 'utf8')).scripts?.['test:unit'] ?? '' : '';
    let dir = dirname(path);
    while (dir !== '.' && !unit(dir)) dir = dirname(dir);
    const script = unit(dir);
    // the packages run from source, as no checkout builds them
    const flags = [...new Set(['--conditions=source', '--test', ...script.match(/--[\w-]+(?:=\S+)?/g) ?? []])];
    const file = relative(dir, path);
    return { path, file, tests, cwd: join(root, dir), args: [...flags, '--test-reporter=spec', ...tests.map(t => `--test-name-pattern=${t.pattern}`), file] };
  });
  // files run side by side; a file never beside itself, as a test may hold a port or a path of its own
  return rounds(async seconds => {
    const began = Date.now(), left = [...runs];
    let red, killed = false;
    await Promise.all(Array.from({ length: Math.max(1, cpus >> 2) }, async () => {
      for (let next; !red && !killed && (next = left.shift());) {
        const done = await run(process.execPath, next.args, { cwd: next.cwd, seconds: seconds - (Date.now() - began) / 1000 });
        if (red) continue;
        if (done.killed) {
          killed = true;
          // a finished test's line; the stopped file's own comes after the stop
          if (/^ *✖ .* \([\d.]+ms\)$/m.test(done.before)) red = `${next.path}\n${done.output}`;
          continue;
        }
        // the file itself passes when no name in it matched
        const none = done.output.includes(`✔ ${next.file} (`) || done.output.includes(`✔ ${join(next.cwd, next.file)} (`);
        if (done.code !== 0 || none) red = `${next.path}\n${none ? 'no test matched its name\n' : ''}${done.output}`;
        for (const t of next.tests) count(counts, key(next.path, t));
      }
    }));
    return { used: (Date.now() - began) / 1000, red, killed };
  });
}

function acceptance(root, files, counts, scratch) {
  const names = files.flatMap(({ tests }) => tests.map(t => t.name));
  const logs = join(scratch, 'acceptance');
  mkdirSync(logs);
  const harness = (pattern, seconds) => run('sh', ['test/e2e-parallel.sh'], { cwd: root, seconds, env: { E2E_RUN: pattern, E2E_LOGS: logs } });
  const once = rounds(async seconds => {
    const done = await harness(`^(${names.join('|')})$`, seconds);
    if (!done.killed) for (const { path, tests } of files) for (const t of tests) count(counts, key(path, t));
    if (!done.killed) return { ...done, red: done.code !== 0 ? done.output : undefined };
    // the harness names a red test at once and prints its log at the end, which a stopped one never reaches
    const failed = [...done.before.matchAll(/^FAIL (\S+)$/gm)].map(([line, name]) => `${line}\n${readFileSync(join(logs, `${name}.log`), 'utf8')}`);
    return { ...done, red: failed.length ? failed.join('\n') : undefined };
  });
  let built = false;
  return async (times, seconds) => {
    // a run of no test compiles what the others find in the caches
    if (!built) await harness('^$');
    built = true;
    return once(times, seconds);
  };
}

function go(root, files, counts) {
  const packages = Map.groupBy(files, ({ path }) => dirname(path));
  const built = new Set();
  return async (times, seconds) => {
    let used = 0, left = packages.size;
    for (const [dir, own] of packages) {
      const test = (args, limit) => run('go', ['test', ...args, `./${dir}`], { cwd: root, seconds: limit });
      if (!built.has(dir)) await test(['-run', '^$']);
      built.add(dir);
      const keys = new Map(own.flatMap(({ path, tests }) => tests.map(t => [t.name, key(path, t)])));
      const done = await test(['-v', '-failfast', `-count=${times}`, '-run', `^(${[...keys.keys()].join('|')})$`], (seconds - used) / left--);
      used += done.used;
      for (const [, name] of done.output.matchAll(/^--- (?:PASS|FAIL|SKIP): (\S+) /gm)) count(counts, keys.get(name));
      if (done.code !== 0 && !done.killed || /^--- FAIL: /m.test(done.killed ? done.before : done.output)) return { used, red: done.output };
      const never = done.killed ? [] : [...keys.values()].filter(name => !counts.has(name));
      if (never.length) return { used, red: `${done.output}\n${never.map(name => `${name} was selected but did not run`).join('\n')}` };
    }
    return { used };
  };
}

// ignored: the Go files of a directory a build constraint keeps out here.
async function ignored(root, dir) {
  const list = await run('go', ['list', '-e', '-f', '{{join .IgnoredGoFiles "\\n"}}', `./${dir}`], { cwd: root });
  return list.output.split('\n').map(name => join(dir, name));
}

const kinds = { browser, node, acceptance, go };

// repeat: the whole run in the checkout `root`; `spin` is how many threads keep the processors busy beside it.
// { code, counts, used }.
export async function repeat({ root, base, seconds = 120, once = 600, least = 10, most = 50, spin, log = console.log }) {
  const install = async () => {
    if (existsSync(join(root, 'node_modules'))) return;
    const done = await run('npm', ['ci', '--prefer-offline'], { cwd: root, env: { ELECTRON_SKIP_BINARY_DOWNLOAD: '1' } });
    if (done.code !== 0) throw Error(`npm ci failed\n${done.output}`);
  };
  const selected = await select(root, base, async () => {
    await install();
    return (await import('typescript')).default;
  });
  const counts = new Map(), chosen = [], excluded = [];
  for (const file of selected) (file.kind === 'go' && (await ignored(root, dirname(file.path))).includes(file.path) ? excluded : chosen).push(file);
  const unbuilt = excluded.flatMap(({ path, tests }) => tests.map(t => `   -  ${key(path, t)}: needs a build tag, not run`));
  if (!chosen.length) {
    log(`repeat-tests: the change adds or edits no ${excluded.length ? 'other ' : ''}test; nothing to run`);
    for (const line of unbuilt) log(line);
    return { code: 0, counts, used: 0 };
  }
  log(`repeat-tests: ${chosen.reduce((n, { tests }) => n + tests.length, 0)} added or edited tests in ${chosen.length} files`);
  if (chosen.some(({ kind }) => kind === 'acceptance')) await install();
  const scratch = mkdtempSync(join(tmpdir(), 'pf-repeat-'));
  // threads, not processes: they end with this one however it ends
  const load = Array.from({ length: spin ?? Math.max(0, cpus - Math.round(loadavg()[0])) }, () => new Worker('for (;;);', { eval: true }));
  const missing = () => chosen.flatMap(({ path, tests }) => tests.flatMap(t => {
    const own = [...counts].filter(([name]) => name.startsWith(`${path}:${t.line} `));
    return own.length ? own.filter(([, runs]) => !runs).map(([name]) => name) : [key(path, t)];
  }));
  let used = 0, red;
  try {
    const all = [...Map.groupBy(chosen, ({ kind }) => kind)].map(([kind, files]) => kinds[kind](root, files, counts, scratch));
    // the first round has its own budget so a slow machine shortens the repeats instead of leaving tests unrun
    const phases = [
      { times: 1, cap: once, own: true },
      { times: least - 1, cap: seconds, own: false },
      { times: most - least, cap: seconds, own: false },
    ];
    for (const { times, cap, own } of phases) {
      if (times <= 0 || red !== undefined) continue;
      if (!own && (used >= seconds || missing().length > 0)) continue;
      const began = used;
      for (let i = 0; i < all.length && red === undefined; i++) {
        const left = own ? cap - (used - began) : cap - used;
        if (left <= 0) break;
        // the first round hands each kind the whole remaining cap so a slow test beside others finishes its run
        const share = own ? left : left / (all.length - i);
        // a share this small would go into starting the runner
        if (!own && share < cap / 24) continue;
        const done = await all[i](times, share);
        used += done.used;
        red = done.red;
      }
    }
  } finally {
    await Promise.all(load.map(worker => worker.terminate()));
    rmSync(scratch, { recursive: true, force: true });
  }
  const never = missing();
  for (const name of never) counts.set(name, 0);
  if (red !== undefined) log(`${red}\nrepeat-tests: a run above is red`);
  log(`repeat-tests: runs of each test in ${Math.round(used)} s`);
  for (const [name, runs] of [...counts].sort(([a], [b]) => a < b ? -1 : 1)) log(`${String(runs).padStart(4)}  ${name}`);
  for (const line of unbuilt) log(line);
  if (red === undefined && never.length) {
    log(`repeat-tests: red, ${never.length} of the tests never ran in ${once} s:`);
    for (const name of never) log(`      ${name}`);
  }
  return { code: red === undefined && !never.length ? 0 : 1, counts, used };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [base, ...rest] = process.argv.slice(2);
  if (!base || rest.length) { console.error('usage: node tools/repeat-tests/repeat.mjs BASE'); process.exit(2); }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => { for (const child of running) stop(child, 'SIGKILL'); process.exit(1); });
  }
  const { code } = await repeat({ root: git('.', 'rev-parse', '--show-toplevel').trim(), base });
  process.exit(code);
}
