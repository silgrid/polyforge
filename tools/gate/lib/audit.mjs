// The release runs this from a clean checkout before npm installs the workspace packages.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 16 << 20 }).split('\0');
const conf = readFileSync('.polyforge/verify-scope.conf', 'utf8');
const stack = /^stack=(.*)$/m.exec(conf)?.[1].trim();
const args = files.includes('go.mod') ? ['--go'] : [];
const locks = files.filter(file => /(^|\/)(package-lock|npm-shrinkwrap)\.json$/.test(file));
for (const dir of [...new Set(locks.map(dirname))].sort()) args.push(`--npm '${dir.replaceAll("'", "'\\''")}'`);
if (!['go', 'npm', 'rust', 'python'].includes(stack) || !args.length) {
  console.error('no dependency-audit command');
  process.exit(1);
}
const level = /^audit_prod_level=(.*)$/m.exec(conf)?.[1].trim();
if (level) {
  if (!['low', 'moderate'].includes(level)) throw new Error('invalid audit_prod_level');
  args.push('--npm-prod-level', level);
}
console.log('sh tools/audit-deps', ...args);
