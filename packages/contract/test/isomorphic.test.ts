// The default entry runs both in the page and on the host. Only the host entry may use Node.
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
  [/['"]\.{1,2}\/[^'"]*contract\//, 'a host protocol import'],
  [/\brequire\s*\(/, 'require()'],
  [/\b(?:process|Buffer|__dirname|__filename|global|setImmediate)\b/, 'a Node global'],
  [/\b(?:window|document|localStorage|sessionStorage)\b/, 'a browser-only global'],
];

test('the sources import only their own files and use no Node or browser-only global', { timeout: 10_000 }, () => {
  const files = sources(src).filter(file => !file.startsWith(join(src, 'contract') + '/'));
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

test('only the kernel is a package dependency', { timeout: 10_000 }, () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(manifest.dependencies, { '@polyforge/kernel': '0.0.0' });
  for (const key of ['devDependencies', 'peerDependencies', 'optionalDependencies']) assert.equal(manifest[key], undefined, key);
});
