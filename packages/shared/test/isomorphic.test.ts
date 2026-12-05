// The package runs in the page (Vite), in the host service's station bundle (esbuild) and under Node's tests: its
// sources use no Node API and no browser-only global, and it depends on nothing.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = new URL('..', import.meta.url).pathname;
const src = join(root, 'src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? sources(join(dir, entry.name)) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [join(dir, entry.name)] : []);
}

/** What a source may not say, each with why. */
const forbidden: [RegExp, string][] = [
  [/\bfrom\s*['"](?!\.{1,2}\/)[^'"]+['"]|\bimport\s*['"](?!\.{1,2}\/)[^'"]+['"]|\bimport\s*\(\s*['"](?!\.{1,2}\/)/, 'an import of a module outside the package (node:*, a package)'],
  [/\brequire\s*\(/, 'require()'],
  [/\b(?:process|Buffer|__dirname|__filename|global|setImmediate)\b/, 'a Node global'],
  [/\b(?:window|document|localStorage|sessionStorage)\b/, 'a browser-only global'],
];

test('the sources import only their own files and use no Node or browser-only global', { timeout: 10_000 }, () => {
  const files = sources(src);
  assert.ok(files.length > 0, 'no sources found');
  const problems: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, block => block.replace(/[^\n]/g, ' '))
      .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
    text.split('\n').forEach((line, index) => {
      for (const [pattern, why] of forbidden) if (pattern.test(line)) problems.push(`${file.slice(root.length)}:${index + 1}: ${why}: ${line.trim()}`);
    });
  }
  assert.deepEqual(problems, []);
});

test('the package depends on nothing', { timeout: 10_000 }, () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) assert.equal(manifest[key], undefined, key);
});
