#!/usr/bin/env node
// rerun.mjs LOG: runs the browser tests red in LOG alone, under the gate's rule for a test red only sometimes.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { browserReds, MOST, TIMES } from '../gate/lib/rerun.mjs';

const LIMIT = 10 * 60_000;
const root = resolve(import.meta.dirname, '../..');
const say = (text) => console.log(`affected-specs: ${text}`);

function rerun({ project, at }, count, timeout) {
  const args = [
    join(root, 'node_modules/@playwright/test/cli.js'), 'test',
    `--project=${project}`, at, `--repeat-each=${TIMES}`,
    '--workers=1', '--max-failures=1', '--reporter=line', '--output=.cache/rerun-results',
  ];
  const done = spawnSync(process.execPath, args, {
    cwd: join(root, 'apps/desktop'), encoding: 'utf8', maxBuffer: 1 << 30, timeout, killSignal: 'SIGKILL',
    env: { ...process.env, CLIENT_FIXTURE_PORT: '31466', CLIENT_BROWSER_WORKERS: '1' },
  });
  const passed = Number(/^ {2}(\d+) passed/m.exec(done.stdout)?.[1]);
  return { green: done.status === 0 && passed >= TIMES * count, output: `${done.stdout}${done.stderr}` };
}

function main(log) {
  const reds = browserReds(readFileSync(log, 'utf8'));
  if (!reds) {
    say('the log does not name every red test, or some never ran: red');
    return 1;
  }
  if (reds.length > MOST) {
    say(`${reds.length} red tests, more than ${MOST}: red`);
    return 1;
  }
  const until = Date.now() + LIMIT;
  let code = 0;
  const places = Map.groupBy(reds, ({ project, at }) => `${project} ${at}`);
  for (const group of places.values()) {
    const left = until - Date.now();
    const { green, output } = left > 0 ? rerun(group[0], group.length, left) : { green: false, output: 'no time left' };
    const names = group.map(({ name }) => name).join('、');
    if (green) {
      say(`偶发 ${names}: ${TIMES} runs alone are green`);
      continue;
    }
    say(`${output}\n${names}: red again alone, or not run ${TIMES} times within the time`);
    code = 1;
  }
  return code;
}

process.exitCode = main(process.argv[2]);
