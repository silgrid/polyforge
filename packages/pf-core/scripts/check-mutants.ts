// check-mutants.ts — the red half of the encoder's tests, reproducible
// (polyforge#286 dev.29 A0). Each mutant is a plausible wrong
// implementation of one Go encoding rule (one is the encoder's own first
// draft); it is applied to a copy of the package and the matching "rule:"
// test of test/gojson.test.ts must fail on it. The unmutated copy must pass.
//
//   node packages/pf-core/scripts/check-mutants.ts     exit 0 = every mutant killed
//
// A mutant whose source text is no longer found is an error (update it with
// the code it breaks).

import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { packageRoot, repoRoot } from './gen-contract.ts';

interface Mutant {
  id: string;
  /** the "rule:" test (a name pattern) that must go red */
  rule: string;
  from: string;
  to: string;
}

const FILE = 'src/contract/gojson.ts';

export const MUTANTS: readonly Mutant[] = [
  { id: 'field-order-sorted', rule: 'rule: field order', from: 'for (const f of t.fields!() as readonly GoField[]) {', to: 'for (const f of [...t.fields!()].sort((a, b) => (a.name < b.name ? -1 : 1))) {' },
  { id: 'omitempty-ignored', rule: 'rule: omitempty', from: '    if (f.omitempty && isEmpty(f.type, fv)) continue;\n', to: '' },
  // the first draft: -0 assumed non-empty (Go 1.26 reflect.IsZero: Float() == 0)
  { id: 'omitempty-negzero-first-draft', rule: 'rule: omitempty', from: "return v === undefined || v === 0; // -0 too: reflect's IsZero is Float() == 0", to: 'return v === undefined || (v === 0 && !Object.is(v, -0));' },
  { id: 'html-never-escaped', rule: 'rule: HTML escaping', from: '(escapeHTML && (c === 0x3c || c === 0x3e || c === 0x26))', to: 'false' },
  { id: 'html-always-escaped', rule: 'rule: HTML escaping', from: '(escapeHTML && (c === 0x3c || c === 0x3e || c === 0x26))', to: '(c === 0x3c || c === 0x3e || c === 0x26)' },
  { id: 'line-separators-literal', rule: 'rule: U\\+2028', from: '} else if (c === 0x2028 || c === 0x2029) {', to: '} else if (false) {' },
  { id: 'time-fraction-zeros-kept', rule: 'rule: time.Time', from: ".slice(0, 9).replace(/0+$/, '');", to: '.slice(0, 9);' },
  { id: 'time-zero-offset-kept', rule: 'rule: time.Time', from: "m[8] === '+00:00' || m[8] === '-00:00' ? 'Z' : m[8]!", to: 'm[8]!' },
  { id: 'nil-slice-as-empty', rule: 'rule: nil slice/map', from: "    case 'slice':\n      if (v === undefined || v === null) return 'null';", to: "    case 'slice':\n      if (v === undefined || v === null) return '[]';" },
  { id: 'nil-map-as-empty', rule: 'rule: nil slice/map', from: "    case 'map':\n      if (v === undefined || v === null) return 'null';", to: "    case 'map':\n      if (v === undefined || v === null) return '{}';" },
  { id: 'map-keys-utf16-order', rule: 'rule: map keys', from: '      if (xs !== ys) return xs ? 1 : -1;', to: '' },
  { id: 'float-negzero-dropped', rule: 'rule: floats', from: "if (n === 0) return Object.is(n, -0) ? '-0' : '0';", to: "if (n === 0) return '0';" },
];

/** The exit code of the rule tests; a red that is not an assertion (a crash, a syntax error) counts as 99. */
function run(dir: string, pattern: string): number {
  const r = spawnSync(process.execPath, ['--test', `--test-name-pattern=${pattern}`, 'test/gojson.test.ts'], { cwd: dir, encoding: 'utf8' });
  const code = r.status ?? 1;
  return code !== 0 && !`${r.stdout}${r.stderr}`.includes('ERR_ASSERTION') ? 99 : code;
}

function copy(): string {
  const root = mkdtempSync(join(tmpdir(), 'pf-core-mutants-'));
  cpSync(packageRoot, join(root, 'packages', 'pf-core'), { recursive: true, filter: (p) => !/[/\\](node_modules|dist)$/.test(p) });
  symlinkSync(join(repoRoot, 'conformance'), join(root, 'conformance'));
  return root;
}

const root = copy();
const pkg = join(root, 'packages', 'pf-core');
const pristine = readFileSync(join(pkg, FILE), 'utf8');
let bad = 0;
try {
  const base = run(pkg, '^rule:');
  console.log(`pristine                          exit ${base}  ${base === 0 ? 'ok' : 'FAIL (the unmutated encoder must pass)'}`);
  if (base !== 0) bad++;
  for (const m of MUTANTS) {
    if (!pristine.includes(m.from)) {
      console.log(`${m.id.padEnd(33)} STALE (source text not found)`);
      bad++;
      continue;
    }
    writeFileSync(join(pkg, FILE), pristine.replace(m.from, m.to));
    const code = run(pkg, `^${m.rule}`);
    const verdict = code === 0 ? 'SURVIVED' : code === 99 ? 'CRASHED (not an assertion)' : 'killed by';
    console.log(`${m.id.padEnd(33)} exit ${code}  ${verdict} "${m.rule.replace(/\\/g, '')}"`);
    if (code === 0 || code === 99) bad++;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(bad === 0 ? `check-mutants: all ${MUTANTS.length} mutants killed` : `check-mutants: ${bad} problem(s)`);
process.exit(bad === 0 ? 0 : 1);
