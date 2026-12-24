// rerun.mjs ITEM LOG TESTS: a red gate item again, only its red tests. Reads their names from the item's log and runs
// each alone, 20 times in a row, the way the item ran it. Exit 0: every one passed every time, and TESTS holds their
// names, one a line; 1: one was red again, or the log does not account for every test of the item (then nothing is
// rerun: what never ran cannot be called passed). Run in the repository root by gate_rerun_failed (lib/rerun.sh).
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const TIMES = 20;
export const MOST = 5;

const escape = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** The red tests of a Playwright run's log; null when some test did not run or the log names fewer than it counts. */
export function browserReds(text) {
  const at = text.search(/^ {2}\d+ failed$/m);
  if (at < 0) return null;
  const [head, ...rest] = text.slice(at).split('\n');
  if (rest.some((line) => /^ {2}\d+ (did not run|interrupted|errors? (was|were) not a part of any test)/.test(line))) return null;
  const reds = [];
  for (const line of rest) {
    const m = /^ {4}\[([^\]]+)\] › (\S+?):(\d+:\d+) › (.*?)[ ─]*$/.exec(line);
    if (!m) break;
    reds.push({ name: `[${m[1]}] › ${m[2]} › ${m[4]}`, project: m[1], at: `${m[2]}:${m[3]}` });
  }
  return reds.length === Number(head.trim().split(' ')[0]) ? reds : null;
}

/** The red tests of a `node --test` log of RUNS runs joined by &&; null when a run of them has no summary. */
export function nodeReds(text, runs = 1) {
  if ((text.match(/^ℹ tests \d+$/gm) ?? []).length !== runs) return null;
  const at = text.lastIndexOf('\n✖ failing tests:\n');
  if (at < 0) return null;
  const tree = text.slice(0, at).split('\n');
  const reds = [...text.slice(at).matchAll(/^test at (.+):\d+:\d+\n(✖ (.+?)(?: \([\d.]+ms\))?)$/gm)].map(([, file, line, title]) => {
    // a subtest runs only with the test around it, whose own line follows it in the tree at the left edge
    const from = tree.findIndex((l) => l.trimStart() === line);
    const top = /^✖ (.+?)(?: \([\d.]+ms\))?$/.exec(tree.slice(Math.max(from, 0)).find((l) => l.startsWith('✖ ')) ?? line)[1];
    return { name: title === file ? file : `${file} › ${title}`, file, title, top: from < 0 ? title : top };
  });
  return reds.length > 0 ? reds : null;
}

/** The red tests of the acceptance harness's outputs (test/e2e-parallel.sh), each of which must hold its verdict. */
export function acceptanceReds(texts) {
  const reds = [];
  for (const text of texts) {
    const verdicts = text.match(/^(ok|FAIL)\te2e\t.*$/gm) ?? [];
    if (verdicts.length !== 1) return null;
    if (verdicts[0].startsWith('ok')) continue;
    const m = /\t(\d+)\/(\d+) tests ran(?:, (\d+) excluded by E2E_SKIP)?, failed: ([^\t]*)\t/.exec(verdicts[0]);
    const names = m?.[4].trim().split(/\s+/).filter(Boolean) ?? [];
    if (names.length === 0 || Number(m[1]) + Number(m[3] ?? 0) !== Number(m[2])) return null;
    reds.push(...names.map((name) => ({ name })));
  }
  return reds.length > 0 ? reds : null;
}

/** The red tests of a `go test PACKAGE...` log; null when a package did not build or stopped before its last test. */
export function goReds(text) {
  if (/^panic: /m.test(text)) return null;
  const reds = [];
  let names = [];
  for (const line of text.split('\n')) {
    const test = /^--- FAIL: (\S+) \(/.exec(line);
    if (test) names.push(test[1]);
    const verdict = /^(?:ok|FAIL)[ \t]+(\S+)(.*)$/.exec(line);
    if (!verdict) continue;
    if (line.startsWith('FAIL') && (names.length === 0 || !/^\t[\d.]+s$/.test(verdict[2]))) return null;
    reds.push(...names.map((name) => ({ name: `${verdict[1]} ${name}`, pkg: verdict[1], test: name })));
    names = [];
  }
  return reds.length > 0 ? reds : null;
}

/** ITEM's red tests and how each is run once more: { name, cwd, argv, env, runs, passed(output) }; null as above. */
function reruns(item, log) {
  const { GATE_OUT } = process.env;
  const text = readFileSync(log, 'utf8');
  const nodeTests = (cwd, env = {}) => {
    const script = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).scripts['test:unit'].split('&&');
    // the runs stop at the first red one: with a summary for each, the last is the red one
    const flags = script.at(-1).match(/--\S+/g);
    return nodeReds(text, script.length)?.map(({ name, file, title, top }) => ({
      name, cwd, env, runs: TIMES,
      argv: [process.execPath, ...flags, ...(title === file ? [] : [`--test-name-pattern=^${escape(top)}$`]), file],
      // a file none of whose tests has the name still passes, under the file's own name
      passed: (out) => title === file || out.split('\n').some((line) => line.trimStart().startsWith(`✔ ${title} (`)),
    }));
  };
  const acceptance = (mode, logs) => acceptanceReds(logs)?.map(({ name }) => ({
    name, cwd: '.', runs: TIMES, argv: ['bash', 'tools/gate/lib/e2e.sh', 'rerun', mode, name],
    passed: (out) => /^ok\te2e\t1 tests \(0 skipped/m.test(out),
  }));
  const suite = (name) => acceptance(name, readdirSync(GATE_OUT).filter((f) => f.startsWith(`e2e-${name}.lane`) && f.endsWith('.out'))
    .map((f) => readFileSync(join(GATE_OUT, f), 'utf8')));
  if (item.startsWith('G8.unit-')) {
    const workspace = item.slice('G8.unit-'.length);
    return nodeTests(workspace === 'pf' ? 'apps/pf' : `packages/${workspace}`, unitTmp());
  }
  switch (item) {
    case 'G0.go-units': return goReds(text)?.map(({ name, pkg, test }) => ({
      name, cwd: '.', env: { GOWORK: 'off' }, runs: TIMES, argv: ['go', 'test', '-count=1', '-v', '-run', `^${test}$`, pkg],
      passed: (out) => out.includes(`\n--- PASS: ${test} (`),
    }));
    case 'G2.e2e': return acceptance('dev', [text]);
    case 'G2.e2e-network': return acceptance('network', [text]);
    case 'G3.kill9': return suite('kill9');
    case 'G6.entry': return suite('entry');
    case 'G8.service-test': return nodeTests(join(GATE_OUT, 'g8/source/apps/station'));
    case 'G8.test-unit': return nodeTests(join(GATE_OUT, 'g8/source/apps/desktop'));
    case 'G8.test-browser': return browserReds(text)?.map(({ name, project, at }) => ({
      name, cwd: join(GATE_OUT, 'g8/source/apps/desktop'), env: { CLIENT_FIXTURE_PORT: '4490', CLIENT_BROWSER_WORKERS: '1' }, runs: 1,
      argv: ['playwright', 'test', `--project=${project}`, at, `--repeat-each=${TIMES}`, '--workers=1', '--max-failures=1',
        '--reporter=line', `--output=${join(GATE_OUT, 'rerun-results')}`],
      passed: (out) => Number(/^ {2}(\d+) passed/m.exec(out)?.[1]) >= TIMES,
    }));
    default: throw new Error(`rerun.mjs: ${item} has no rerun`);
  }
}

// The unit runner gives the workspaces a short real directory for a TMPDIR that is a symlink (tools/test-unit.sh).
let tmp;
function unitTmp() {
  if (!process.env.TMPDIR || !lstatSync(process.env.TMPDIR).isSymbolicLink()) return {};
  tmp ??= mkdtempSync('/tmp/pf-gate-rerun-');
  return { TMPDIR: tmp };
}

function main(item, log, tests) {
  const list = reruns(item, log);
  if (!list) { console.log('日志里取不全红的测试'); return 1; }
  if (list.length > MOST) { console.log(`红了 ${list.length} 条，超过 ${MOST} 条`); return 1; }
  const done = new Set();
  for (const { name, cwd, env, argv, runs, passed } of list) {
    if (done.has(argv.join('\0'))) continue;   // tests declared on one line rerun together
    done.add(argv.join('\0'));
    const bin = [cwd, '.', join(process.env.GATE_OUT, 'g8/source')].map((dir) => resolve(dir, 'node_modules/.bin'));
    for (let i = 1; i <= runs; i++) {
      const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...env, PATH: [...bin, process.env.PATH].join(delimiter) } });
      if (r.error) throw r.error;
      if (r.status !== 0 || !passed(r.stdout)) {
        console.log(`${r.stdout}${r.stderr}\n${name}：复跑${runs > 1 ? `第 ${i} 次` : ''}没过`);
        return 1;
      }
    }
    console.log(`${name}：连跑 ${TIMES} 次全过`);
  }
  writeFileSync(tests, list.map(({ name }) => `${name.replaceAll('\t', ' ')}\n`).join(''));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exitCode = main(...process.argv.slice(2));
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}
