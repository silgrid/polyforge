import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse, parseAllDocuments } from 'yaml';

const repoRoot = resolve(import.meta.dirname, '../../..');

function yamlFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'bad') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yamlFiles(p, out);
    else if (/\.ya?ml$/.test(e.name) || (/\.md$/.test(e.name) && /^(skills|workflows|tools\/scenario\/lanes)\//.test(p.slice(repoRoot.length + 1)))) out.push(p);
  }
  return out;
}

test('every YAML file of the repository (and every skill and lane Markdown frontmatter) still reads', { timeout: 60_000 }, () => {
  const failures: string[] = [];
  let n = 0;
  const headers = new Set<string>();
  for (const dir of ['workflows', 'skills', 'internal', 'deploy', '.github', 'apps/station', 'apps/ios', 'docs', 'tools/scenario/lanes']) {
    const files = yamlFiles(join(repoRoot, dir));
    for (const f of files) {
      let text = readFileSync(f, 'utf8');
      if (f.endsWith('.md')) {
        const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
        if (/(LANE|SKILL)\.md$/.test(f)) assert.ok(m, `missing frontmatter: ${f}`);
        if (!m) continue;
        headers.add(f.slice(repoRoot.length + 1));
        text = m[1]!;
      }
      n++;
      try {
        for (const doc of parseAllDocuments(text)) {
          if (doc.errors.length) throw doc.errors[0];
          doc.toJS();
        }
      } catch (e) {
        failures.push(`${f.slice(repoRoot.length + 1)}: ${(e as Error).message}`);
      }
    }
  }
  for (const lane of ['develop', 'epic', 'integrate', 'micro', 'rehearse', 'release']) {
    assert.ok(headers.has(`workflows/${lane}/LANE.md`), `missing factory lane: ${lane}`);
  }
  assert.ok(n >= 19, `${n} YAML and frontmatter files read`);
  // The API schemas are also YAML flow documents. Check their complete trees against the JSON reader.
  const schemas = join(repoRoot, 'conformance/schema/api');
  for (const file of readdirSync(schemas).filter(name => name.endsWith('.schema.json'))) {
    const text = readFileSync(join(schemas, file), 'utf8');
    const expected = JSON.parse(text, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value) ? new Map(Object.entries(value)) : value);
    assert.deepEqual(parse(text, { mapAsMap: true }), expected, file);
    n++;
  }
  assert.ok(n >= 50, `${n} files read`);
  assert.deepEqual(failures, []);
});
