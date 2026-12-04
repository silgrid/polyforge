// mutants.ts — the parse half's mutation check (polyforge#286 dev.29 HX1). Not part of test:unit: run it by hand,
// `node --conditions=source packages/harness/test/parse/mutants.ts`. Each mutant rewrites one spot of src/parse,
// runs the parse tests, expects them to fail, and puts the file back; the exit code is 0 only when every mutant is
// killed.

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pkg = fileURLToPath(new URL('../../', import.meta.url));
const src = `${pkg}src/parse/`;

const mutants: { name: string; file: string; from: string; to: string }[] = [
  { name: 'a claude heartbeat counts as inner activity', file: 'claude.ts',
    from: "sink.alive(); // the harness's heartbeat for a running call", to: 'sink.toolActive(rec.parentToolUseId);' },
  { name: 'D7: 529 is no longer overloaded', file: 'claude.ts', from: 'status === 529', to: 'status === 530' },
  { name: 'D7: the message bound moves to 401 bytes', file: 'claude.ts', from: 'goTruncateBytes(m, 400)', to: 'goTruncateBytes(m, 401)' },
  { name: 'a tool result no longer owes the next model call', file: 'claude.ts',
    from: 'if (ended) sink.waitingModel();', to: 'if (ended) sink.alive();' },
  { name: 'the tool args bound doubles', file: 'claude.ts', from: 'const maxToolArgsBytes = 8 << 10;', to: 'const maxToolArgsBytes = 8 << 11;' },
  { name: 'a user replay echo counts as the turn\'s tool result', file: 'claude.ts',
    from: 'isReplay: raw.isReplay === true,', to: 'isReplay: false,' },
  { name: 'a retrying pi agent_end is a final error', file: 'pi.ts',
    from: "last.stopReason === 'error' && !rec.willRetry", to: "last.stopReason === 'error'" },
  { name: 'a pi plain tool update is inner activity', file: 'pi.ts',
    from: 'if (rec.toolName === PiSubagentTool)', to: "if (rec.toolName !== '')" },
  { name: 'the first of duplicate keys wins the raw text', file: 'gojson.ts',
    from: 'if (name === key) found = text.slice(i, valueEnd);', to: 'if (name === key && found === undefined) found = text.slice(i, valueEnd);' },
  { name: 'Go int accepts fractions', file: 'gojson.ts',
    from: "case 'int': return typeof value === 'number' && Number.isInteger(value)", to: "case 'int': return typeof value === 'number'" },
  { name: 'a split character keeps one U+FFFD only', file: 'gojson.ts',
    from: "'\\ufffd'.repeat(n - start)", to: "'\\ufffd'" },
  { name: 'pi usage charges cache reads', file: 'usage.ts',
    from: 'num(u.input) + num(u.output) + num(u.cacheWrite)', to: 'num(u.input) + num(u.output) + num(u.cacheWrite) + num(u.cacheRead)' },
  { name: 'claude usage is counted per record, not per message id', file: 'usage.ts',
    from: "(id === '' || !this.#claudeSeen.has(id))", to: 'true' },
  { name: 'the context fold takes a later smaller output count', file: 'claudecontext.ts',
    from: "key === 'output_tokens' ? Math.max(this.#step.parts[key] ?? 0, part) : part", to: 'part' },
  { name: 'the receive time keeps trailing zeros', file: 'context.ts',
    from: ".replace(/0+$/, '')", to: '' },
];

let killed = 0;
for (const m of mutants) {
  const path = `${src}${m.file}`;
  const original = readFileSync(path, 'utf8');
  if (!original.includes(m.from)) {
    console.log(`MISSING  ${m.name}: ${m.from}`);
    process.exitCode = 1;
    continue;
  }
  writeFileSync(path, original.replace(m.from, m.to));
  try {
    const env = { ...process.env };
    delete env.NODE_ENV;
    const r = spawnSync(process.execPath, ['--conditions=source', '--test', 'test/parse/r11-parsed.test.ts', 'test/parse/translators.test.ts',
      'test/parse/usage.test.ts', 'test/parse/context.test.ts', 'test/parse/claudecontext.test.ts', 'test/parse/xval.test.ts',
      'test/parse/vparity.test.ts'],
    { cwd: pkg, env, encoding: 'utf8', timeout: 600_000 });
    const failed = /^ℹ fail (\d+)/m.exec(r.stdout)?.[1] ?? '?';
    if (r.status !== 0) {
      killed++;
      console.log(`killed   ${m.name} (${failed} failing)`);
    } else {
      console.log(`SURVIVED ${m.name}`);
      process.exitCode = 1;
    }
  } finally {
    writeFileSync(path, original);
  }
}
console.log(`${killed}/${mutants.length} killed`);
