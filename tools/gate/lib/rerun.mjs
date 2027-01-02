// rerun.mjs ITEM LOG TESTS. Exit 1 also when the log does not account for every test: what never ran cannot be called
// passed.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const TIMES = 20;
export const MOST = 5;

const escape = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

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

export function nodeReds(text, runs = 1) {
  if ((text.match(/^ℹ tests \d+$/gm) ?? []).length !== runs) return null;
  const at = text.lastIndexOf('\n✖ failing tests:\n');
  if (at < 0) return null;
  const tree = text.slice(0, at).split('\n');
  const reds = [...text.slice(at).matchAll(/^test at (.+):\d+:\d+\n(✖ (.+?)(?: \([\d.]+ms\))?)$/gm)].map(([, file, line, title]) => {
    const from = tree.findIndex((l) => l.trimStart() === line);
    const top = /^✖ (.+?)(?: \([\d.]+ms\))?$/.exec(tree.slice(Math.max(from, 0)).find((l) => l.startsWith('✖ ')) ?? line)[1];
    return { name: title === file ? file : `${file} › ${title}`, file, title, top: from < 0 ? title : top };
  });
  return reds.length > 0 ? reds : null;
}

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

export function goReds(text) {
  if (/^panic: /m.test(text)) return null;
  const reds = [];
  const lines = text.split('\n');
  let names = [];
  for (const [i, line] of lines.entries()) {
    const test = /^--- FAIL: (\S+) \(/.exec(line);
    if (test) names.push(test[1]);
    const verdict = /^(?:ok|FAIL)[ \t]+(\S+)(.*)$/.exec(line);
    if (!verdict) continue;
    const ended = /\nFAIL\n(exit status 1\n)?$/.test(`\n${lines.slice(Math.max(i - 2, 0), i).join('\n')}\n`);
    if (line.startsWith('FAIL') && (names.length === 0 || !ended || !/^\t[\d.]+s$/.test(verdict[2]))) return null;
    reds.push(...names.map((name) => ({ name: `${verdict[1]} ${name}`, pkg: verdict[1], test: name })));
    names = [];
  }
  return reds.length > 0 ? reds : null;
}

const commands = (reds, argv, passed, how) => [...Map.groupBy(reds, (red) => argv(red).join('\0')).values()]
  .map((group) => ({
    names: group.map(({ name }) => name).join('、'),
    argv: argv(group[0]),
    runs: TIMES,
    passed: (out) => passed(out, group),
    file: group[0].file,
    ...how,
  }));

function plan(item, log) {
  const { GATE_OUT } = process.env;
  const text = readFileSync(log, 'utf8');
  const nodeTests = (cwd) => {
    const script = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).scripts['test:unit'].split('&&');
    const node = [process.execPath, ...script.at(-1).match(/--\S+/g)];
    const reds = nodeReds(text, script.length);
    const passed = (out, group) => {
      const green = out.split('\n').flatMap((line) => /^\s*✔ (.+) \([\d.]+ms\)$/.exec(line)?.[1] ?? []);
      return group.every(({ title, file }) => green.some((name) => (title === file ? name !== file : name === title)));
    };
    const alone = ({ title, file, top }) => [...node, ...(title === file ? [] : [`--test-name-pattern=^${escape(top)}$`]), file];
    return reds && { reds, reruns: [...commands(reds, alone, passed, { cwd }),
      // the red log does not tell when a crash of the file kept the tests after the red one from running
      ...commands(reds, ({ file }) => [...node, file], passed, { cwd, runs: 1, whole: true })] };
  };
  const acceptance = (mode, logs) => {
    const reds = acceptanceReds(logs);
    return reds && { reds, reruns: commands(reds, ({ name }) => ['bash', 'tools/gate/lib/e2e.sh', 'rerun', mode, name],
      (out) => /^ok\te2e\t1 tests \(0 skipped/m.test(out), { cwd: '.' }) };
  };
  const suite = (name) => acceptance(name, readdirSync(GATE_OUT).filter((f) => f.startsWith(`e2e-${name}.lane`) && f.endsWith('.out'))
    .map((f) => readFileSync(join(GATE_OUT, f), 'utf8')));
  if (item.startsWith('G8.unit-')) {
    const workspace = item.slice('G8.unit-'.length);
    return nodeTests(workspace === 'pf' ? 'apps/pf' : `packages/${workspace}`);
  }
  switch (item) {
    case 'G0.go-units': {
      const reds = goReds(text);
      return reds && { reds, reruns: commands(reds, ({ pkg, test }) => ['go', 'test', '-count=1', '-v', '-run', `^${test}$`, pkg],
        (out, [{ test }]) => out.includes(`\n--- PASS: ${test} (`), { cwd: '.', env: { GOWORK: 'off' } }) };
    }
    case 'G2.e2e': return acceptance('dev', [text]);
    case 'G2.e2e-network': return acceptance('network', [text]);
    case 'G3.kill9': return suite('kill9');
    case 'G6.entry': return suite('entry');
    case 'G8.service-test': return nodeTests(join(GATE_OUT, 'g8/source/apps/station'));
    case 'G8.test-unit': return nodeTests(join(GATE_OUT, 'g8/source/apps/desktop'));
    case 'G8.test-browser': {
      const reds = browserReds(text);
      return reds && { reds, reruns: commands(reds, ({ project, at }) => ['playwright', 'test', `--project=${project}`, at, `--repeat-each=${TIMES}`,
        '--workers=1', '--max-failures=1', '--reporter=line', `--output=${join(GATE_OUT, 'rerun-results')}`],
      (out, group) => Number(/^ {2}(\d+) passed/m.exec(out)?.[1]) >= TIMES * group.length,
      { cwd: join(GATE_OUT, 'g8/source/apps/desktop'), env: { CLIENT_FIXTURE_PORT: '4490', CLIENT_BROWSER_WORKERS: '1' }, runs: 1 }) };
    }
    default: throw new Error(`rerun.mjs: ${item} has no rerun`);
  }
}

function main(item, log, tests) {
  const { reds, reruns } = plan(item, log) ?? {};
  if (!reds) { console.log('日志里取不全红的测试'); return 1; }
  if (reds.length > MOST) { console.log(`红了 ${reds.length} 条，超过 ${MOST} 条`); return 1; }
  const source = join(process.env.GATE_OUT, 'g8/source');
  const failed = [];
  const failedFiles = new Set();
  for (const { names, cwd, env, argv, runs, passed, file, whole } of reruns) {
    if (whole && failedFiles.has(file)) continue;
    // npm's own path: a program of the other copy would load its own Playwright beside the one the specs import
    const bin = [cwd, cwd.startsWith(source) ? source : '.'].map((dir) => resolve(dir, 'node_modules/.bin'));
    let ok = true;
    for (let i = 1; i <= runs; i++) {
      const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...env, PATH: [...bin, process.env.PATH].join(delimiter) } });
      if (r.error) throw r.error;
      if (r.status !== 0 || !passed(r.stdout)) {
        console.log(`${r.stdout}${r.stderr}\n${names}：复跑没过（${argv.join(' ')}，第 ${i} 次）`);
        failed.push(names);
        if (file) failedFiles.add(file);
        ok = false;
        break;
      }
    }
    if (ok) console.log(`${names}：复跑全过（${argv.join(' ')}，${runs} 次）`);
  }
  if (failed.length > 0) {
    console.log(`${failed.join('、')}：复跑没过`);
    return 1;
  }
  writeFileSync(tests, reds.map(({ name }) => `${name.replaceAll('\t', ' ')}\n`).join(''));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main(...process.argv.slice(2));
}
