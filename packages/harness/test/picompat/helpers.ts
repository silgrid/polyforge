// Test helpers of the Pi extension self-check (polyforge#286 dev.29 HX2): V's stand-in for Pi
// (apps/workstation/service/test/pi-extensions.test.ts), which "loads" each -e file (a file saying BROKEN makes it
// exit as Pi does), sends the handshake a file names (HELLO <id> <protocol> <tool,…>) as Pi's session_start would,
// then answers RPC commands unless a file says HANG; each run is logged next to the script.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

export const fakePi = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(new URL('./runs.jsonl', import.meta.url), JSON.stringify({ args, cwd: process.cwd(), env: process.env }) + '\\n');
const entries = args.flatMap((arg, index) => arg === '-e' ? [args[index + 1]] : []);
const texts = entries.map(entry => readFileSync(entry, 'utf8'));
const broken = entries.find((entry, index) => texts[index].includes('BROKEN'));
if (broken) {
  process.stderr.write('Error: Failed to load extension "' + broken + '": ParseError: Missing semicolon.\\nHint: Start without extensions using "pi -ne".\\n');
  process.exit(1);
}
for (const [index, text] of texts.entries()) {
  const hello = /HELLO (\\S+) (\\d+) (\\S+)/.exec(text);
  if (hello) process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: String(index), method: 'notify',
    message: JSON.stringify({ polyforgeExtension: hello[1], protocol: Number(hello[2]), version: 'fixture', tools: hello[3].split(',') }) }) + '\\n');
}
const hang = texts.some(text => text.includes('HANG'));
let buffer = '';
for await (const chunk of process.stdin) {
  buffer += chunk;
  for (let end; (end = buffer.indexOf('\\n')) !== -1; buffer = buffer.slice(end + 1)) {
    const { id, type } = JSON.parse(buffer.slice(0, end));
    if (!hang) process.stdout.write(JSON.stringify({ id, type: 'response', command: type, success: true, data: {} }) + '\\n');
  }
}
`;

/** V's Bundle extensions (pi-extensions.ts bundledPiExtensions). */
export const bundled = [
  { id: 'bg-tasks', tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop'] },
  { id: 'subagents', tools: ['Agent', 'steer_subagent', 'get_subagent_result'] },
] as const;

export interface Setup {
  dir: string;
  binary: string;
  root: string;
  runs: () => Promise<{ args: string[]; cwd: string; env: Record<string, string> }[]>;
}

/** A fake Pi and a Bundle-shaped extension root (`<root>/<id>/index.ts`), file contents overridable per id. */
export async function setup(t: TestContext, contents: Record<string, string> = {}): Promise<Setup> {
  const dir = await mkdtemp(join(tmpdir(), 'hx2-pi-extensions-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'pi.mjs');
  await writeFile(binary, fakePi, { mode: 0o700 });
  const root = join(dir, 'bundle', 'pi-extensions');
  for (const { id, tools } of bundled) {
    await mkdir(join(root, id), { recursive: true });
    await writeFile(join(root, id, 'index.ts'), contents[id] ?? `// HELLO ${id} 2 ${tools.join(',')}\nexport default () => {};\n`);
  }
  const runs = async () => {
    const text = await readFile(join(dir, 'runs.jsonl'), 'utf8').catch(() => '');
    return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { args: string[]; cwd: string; env: Record<string, string> });
  };
  return { dir, binary, root, runs };
}
