#!/usr/bin/env node
// A fake pf for the built-in AIHub tests (host-aihub.test.ts). Beside this script: default-config.json answers
// `config list` of the default Cell, cell-list.json answers `cell list`, and `cell rotate-key` answers applied; any
// other call (or a missing file) fails as pf does without a daemon. Every call's argv is appended to calls.jsonl there.
// The station passes pf only its environment allowlist, so the files are found by the script's own path.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const here = dirname(process.argv[1]);
const argv = process.argv.slice(2);
appendFileSync(join(here, 'calls.jsonl'), `${JSON.stringify(argv)}\n`);
let profile = 'default';
const rest = [];
for (let index = 0; index < argv.length; index++) {
  if (argv[index] === '--profile') profile = argv[++index];
  else if (argv[index] !== '--json') rest.push(argv[index]);
}
const answer = name => {
  const file = join(here, name);
  if (!existsSync(file)) return;
  process.stdout.write(readFileSync(file, 'utf8'));
  process.exit(0);
};
const command = rest.join(' ');
if (command === 'config list' && profile === 'default') answer('default-config.json');
if (command === 'cell list') answer('cell-list.json');
if (command === 'cell rotate-key default') {
  process.stdout.write(`${JSON.stringify({ profile: 'default', status: 'applied', detail: 'fixture' })}\n`);
  process.exit(0);
}
process.stderr.write(`${JSON.stringify({ code: 'DAEMON-410', detail: 'fixture: no answer' })}\n`);
process.exit(1);
