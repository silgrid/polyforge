// The yaml parse side over npm `yaml` (src/yaml/compose.ts, polyforge#286
// dev.30 COMPAT): what a rollback to dev.31 reads alike — every text the Go
// pf refused and npm `yaml` alone would take stays refused
// (conformance/tables/yaml-go-rejects.json), every YAML file of the
// repository still reads — and yaml.v3's Node trees: tags, styles,
// positions, aliases, documents, the refusals compose.ts adds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AliasNode, Decoder, DoubleQuotedStyle, FlowStyle, FoldedStyle, LiteralStyle, MappingNode, ScalarNode, SequenceNode,
  SingleQuotedStyle, TaggedStyle, YAMLError, YAMLPanic, unmarshal, unmarshalNode, y, type Node,
} from '../src/yaml/index.ts';
const repoRoot = resolve(import.meta.dirname, '../../..');

const bytes = (s: string) => new TextEncoder().encode(s);
const root = (s: string): Node => unmarshalNode(bytes(s)).content[0]!;
const refusal = (s: string | Uint8Array): string => {
  try {
    unmarshal(typeof s === 'string' ? bytes(s) : s, y.any);
  } catch (e) {
    if (e instanceof YAMLError || e instanceof YAMLPanic) return e.message;
    throw e;
  }
  return '';
};

// Go refuses these too, but npm `yaml`'s reading of them is not refused here: a `?` then a tab in a flow
// sequence, `{&a :- 1}`, and a byte-order mark after a block scalar's `|` in a later document. No pf writer
// emits any of them.
const STILL_ACCEPTED = ['mut-113', 'mut-14', 'mut-703'];

test('every text the Go pf refused and npm yaml alone takes stays refused (a rollback to dev.31 reads what pf took)', { timeout: 30_000 }, () => {
  const table = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'yaml-go-rejects.json'), 'utf8'));
  assert.ok(table.samples.length >= 142);
  const accepted: string[] = [];
  for (const s of table.samples) {
    if (refusal(new Uint8Array(Buffer.from(s.in, 'base64'))) === '') accepted.push(s.name);
  }
  assert.deepEqual(accepted.sort(), STILL_ACCEPTED);
});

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
        const d = new Decoder(bytes(text));
        while (d.decode() !== null);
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
    assert.deepEqual(unmarshal(bytes(text), y.any), expected, file);
    n++;
  }
  assert.ok(n >= 50, `${n} files read`);
  assert.deepEqual(failures, []);
});

test('tags are yaml.v3’s: a plain scalar resolves as Go resolved it, a quoted or block one is !!str, an explicit tag is kept', { timeout: 10_000 }, () => {
  const m = root('a: 1\nb: true\nc: ~\nd: 0777\ne: 1_000\nf: 2001-12-14\ng: "1"\nh: |\n  x\ni: !!str 1\nj: ! 12\nk: !foo%41 x\n<<: {}\n');
  const tags = Object.fromEntries(Array.from({ length: m.content.length / 2 }, (_, i) => [m.content[2 * i]!.value, m.content[2 * i + 1]!]));
  assert.deepEqual(
    Object.fromEntries(Object.entries(tags).map(([k, n]) => [k, n.tag])),
    { a: '!!int', b: '!!bool', c: '!!null', d: '!!int', e: '!!int', f: '!!timestamp', g: '!!str', h: '!!str', i: '!!str', j: '!!int', k: '!fooA', '<<': '!!map' },
  );
  assert.equal(m.content[m.content.length - 2]!.tag, '!!merge');
  assert.equal(tags['i']!.style, TaggedStyle);
  assert.equal(tags['j']!.style, 0);
  assert.equal(unmarshal(bytes('a: 0777'), y.map(y.int)) instanceof Map ? (unmarshal(bytes('a: 0777'), y.map(y.int)) as Map<string, bigint>).get('a') : null, 511n);
});

test('styles: quoted, block and flow', { timeout: 10_000 }, () => {
  const m = root("a: 'x'\nb: \"y\"\nc: |\n  l\nd: >\n  f\ne: [1]\nf: {g: 1}\n");
  assert.deepEqual([1, 3, 5, 7, 9, 11].map((i) => m.content[i]!.style), [SingleQuotedStyle, DoubleQuotedStyle, LiteralStyle, FoldedStyle, FlowStyle, FlowStyle]);
  assert.deepEqual([m.content[9]!.kind, m.content[11]!.kind], [SequenceNode, MappingNode]);
});

test('positions are yaml.v3’s: 1-based, a node at its anchor or tag, an empty value after its `:`, a missing one at the next token, characters counted', { timeout: 10_000 }, () => {
  const m = root('k: &x\n  a: 1\nb:\n? c\nd: [😀, &y z]\n');
  const at = (n: Node) => `${n.line}:${n.column}`;
  assert.equal(at(m), '1:1');
  assert.equal(at(m.content[1]!), '1:4'); // the anchored mapping starts at its anchor
  assert.equal(at(m.content[3]!), '3:3'); // b's empty value sits after the `:`
  assert.equal(at(m.content[5]!), '5:1'); // c's missing value is where the next token starts
  assert.equal(at(m.content[7]!.content[1]!), '5:8'); // 😀 is one character
  assert.equal(at(root('  a: 1\n')), '1:3');
});

test('aliases point at their anchor; an unknown one, or a name beyond [0-9A-Za-z_-], is refused', { timeout: 10_000 }, () => {
  const m = root('a: &x [1]\nb: *x\n');
  assert.equal(m.content[3]!.kind, AliasNode);
  assert.equal(m.content[3]!.alias, m.content[1]);
  assert.equal(refusal('a: *nope\n'), "yaml: unknown anchor 'nope' referenced");
  assert.match(refusal('a: &x@ 1\n'), /^yaml: line 1: /);
});

test('the refusals compose.ts adds to npm yaml’s, and npm yaml’s own as "yaml: line N: …"', { timeout: 10_000 }, () => {
  for (const s of [
    'a: \x01\n', '%YAML 1.2\n---\na: 1\n', '%TAG !e! a:\n%TAG !e! b:\n---\na: 1\n', '%FOO\n---\na: 1\n', ': v\n', '{: v}\n',
    '- \tb\n', 'k:\n  a: b\n  \t\n  c: d\n', 'a: |\n  \tx\n', 'a: "\\ud800"\n', 'a: !<> v\n', '...\n', '{a\n: 1}\n', 'name: [\n',
  ]) {
    assert.match(refusal(s), /^yaml: line \d+: /, JSON.stringify(s));
  }
  assert.equal(refusal(new Uint8Array([0x61, 0x3a, 0x20, 0xff])), 'yaml: invalid UTF-8');
  // what yaml.v3 takes: an explicit empty key, a tab after a key's `:`, a lone CR breaking lines
  for (const s of ['? \n: a\n', 'a:\tb\n', 'a: 1\rb: 2\r', 'a:\n  x\n \t\n', '{&a : 1}\n']) assert.equal(refusal(s), '', JSON.stringify(s));
});

test('documents come one at a time: a defect after a document is the next read’s', { timeout: 10_000 }, () => {
  const d = new Decoder(bytes('{a: 1}\nb: 2\n'));
  assert.equal(d.decode()!.content[0]!.kind, MappingNode);
  assert.throws(() => d.decode(), YAMLError);
  const two = new Decoder(bytes('a: 1\n---\nb: 2\n'));
  assert.equal(two.decode()!.content[0]!.content[0]!.value, 'a');
  assert.equal(two.decode()!.content[0]!.content[0]!.value, 'b');
  assert.equal(two.decode(), null);
  assert.equal(new Decoder(bytes('')).decode(), null);
  assert.equal(new Decoder(bytes('# only\n')).decode(), null);
  assert.equal(unmarshalNode(bytes('')).kind, 0);
  // Unmarshal reads the first document only
  assert.equal(refusal('a: 1\n---\nb: [\n'), '');
  assert.equal(root('"x"').kind, ScalarNode);
});
