// The generated contract (src/contract/gen/: the Go AIHub's wire types and the
// error codes) is exactly what scripts/gen-contract.ts makes of conformance/
// today, and agrees with its sources: a schema, layout or error code changed in
// conformance/ without regenerating is red here (conformance/schema and the
// tables are frozen from the Go export: their Go writers,
// conformance/go/{schemagen,contracttables}, went with the Go pf). The hand-maintained rest (cli, protocol, crash
// points) is checked for its own consistency.

import { GoRawJSON, PfError } from '@polyforge/kernel';
import { envelopeLine } from '../index.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CRASHPOINTS, ERROR_CODES, ERROR_CODE_TABLE, api, cli, marshal, protocol,
  type GoField, type GoType,
} from '../src/contract/index.ts';
import { messageImageLimits, messageImageTypes } from '../src/message-images.ts';
import { generate, repoRoot, stale } from '../scripts/gen-contract.ts';

const readJSON = (rel: string) => JSON.parse(readFileSync(join(repoRoot, rel), 'utf8'));

test('src/contract/gen/ is current (node packages/contract/scripts/gen-contract.ts regenerates it)', () => {
  assert.deepEqual(stale(generate()), []);
});

test('a chat message takes the images AIHub does', () => {
  const go = readFileSync(join(repoRoot, 'internal/common/api/messaging.go'), 'utf8');
  const { count, bytes, totalBytes } = messageImageLimits;
  assert.match(go, new RegExp(`MessageImagesMax += ${count}\n`));
  assert.match(go, new RegExp(`MessageImageMaxBytes += ${bytes >> 20} << 20\n`));
  assert.match(go, new RegExp(`MessageImagesMaxBytes += ${totalBytes >> 20} << 20\n`));
  assert.ok(go.includes(`MessageImageTypes = []string{${messageImageTypes.map(type => `"${type}"`).join(', ')}}`));
});

/** "WorkItem.schema.json" → "WorkItem" (the generator's tsName). */
const typeName = (f: string) => f.replace(/\.schema\.json$/, '').split('.').map((p) => p[0]!.toUpperCase() + p.slice(1)).join('');

test('one api interface and descriptor per schema file, fields in go-layout.json order with its tag options', () => {
  const layout = readJSON('conformance/tables/go-layout.json').types;
  const files = readdirSync(join(repoRoot, 'conformance', 'schema', 'api'));
  assert.equal(api.TYPE_COUNT, files.length);
  for (const f of files) {
    const t = (api as Record<string, unknown>)[typeName(f)] as GoType;
    assert.equal(t?.kind, 'struct', `api.${typeName(f)}`);
    const fields = t.fields!() as readonly GoField[];
    const want = layout[`api/${f}`].fields;
    assert.deepEqual(
      fields.map((x) => [x.name, Boolean(x.omitempty)]),
      want.map((x: any) => [x.name, Boolean(x.omitempty)]),
      `api/${f}`,
    );
  }
});

test('the hand-maintained cli and protocol: every exported interface has its struct descriptor of the same Go name', () => {
  for (const [mod, ns] of [['cli', cli], ['protocol', protocol]] as const) {
    let n = 0;
    for (const [name, v] of Object.entries(ns)) {
      const t = v as GoType;
      if (typeof t !== 'object' || t === null || t.kind !== 'struct') continue;
      // the Go name, its package dropped when it is the module's own ("modelhealth.Cell" is cli.ModelhealthCell)
      assert.equal(t.name!.replace(`${mod}.`, '').replace('.', '').toLowerCase(), name.toLowerCase(), `${mod}.${name} is ${t.name}`);
      const names = (t.fields!() as readonly GoField[]).map((f) => f.name);
      assert.equal(new Set(names).size, names.length, `${mod}.${name}: a field twice`);
      n++;
    }
    assert.ok(n > 0, mod);
  }
});

// a validator for the schema subset R7 writes (type, required, properties,
// items, additionalProperties, anyOf, $ref, min/maxItems)
function validate(schema: any, v: unknown, base: string, path: string, errs: string[]): void {
  if (schema.$ref) {
    const target = new URL(schema.$ref, base);
    const rel = target.pathname.replace('/conformance/schema/', '');
    validate(readJSON(`conformance/schema/${rel}`), v, target.href, path, errs);
    return;
  }
  if (schema.anyOf) {
    const ok = schema.anyOf.some((s: any) => {
      const e: string[] = [];
      validate(s, v, base, path, e);
      return e.length === 0;
    });
    if (!ok) errs.push(`${path}: matches no anyOf branch`);
    return;
  }
  if (schema.type === undefined) return;
  const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
  const kind = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v === 'object' ? 'object' : typeof v;
  if (!types.includes(kind) && !(kind === 'integer' && types.includes('number'))) {
    errs.push(`${path}: ${kind} is not ${types.join('|')}`);
    return;
  }
  if (kind === 'object') {
    const o = v as Record<string, unknown>;
    for (const r of schema.required ?? []) if (!(r in o)) errs.push(`${path}.${r}: required, absent`);
    for (const [k, x] of Object.entries(o)) {
      const ps = schema.properties?.[k] ?? schema.additionalProperties;
      if (ps === undefined) errs.push(`${path}.${k}: not a property`);
      else validate(ps, x, base, `${path}.${k}`, errs);
    }
  }
  if (kind === 'array') {
    const a = v as unknown[];
    if (schema.minItems !== undefined && a.length < schema.minItems) errs.push(`${path}: fewer than ${schema.minItems} items`);
    a.forEach((x, i) => validate(schema.items, x, base, `${path}[${i}]`, errs));
  }
}

test("every api type's zero value, encoded from its descriptor, validates against its schema (descriptor and schema agree)", () => {
  for (const f of readdirSync(join(repoRoot, 'conformance', 'schema', 'api'))) {
    const schema = readJSON(`conformance/schema/api/${f}`);
    const t = (api as Record<string, unknown>)[typeName(f)] as GoType;
    const errs: string[] = [];
    validate(schema, JSON.parse(marshal(t, {})), schema.$id, typeName(f), errs);
    assert.deepEqual(errs, [], `api/${f}`);
  }
});

test('error codes: exactly those of error-codes.json', () => {
  const doc = readJSON('conformance/schema/error-codes.json');
  assert.deepEqual(
    ERROR_CODE_TABLE.map((c) => [c.code, c.name, c.family, c.httpStatus]),
    doc.codes.map((c: any) => [c.code, c.name, c.family, c.http_status]),
  );
  assert.equal(ERROR_CODES.ErrDaemonForbidden, 'DAEMON-403');
});

test('crash points: each named once, and the TS-only ones', () => {
  assert.equal(new Set(CRASHPOINTS.map((p) => p.point)).size, CRASHPOINTS.length, 'no point twice');
  // the TS-only points: seal.wrapping (the done close's two session ends), the run
  // notes' seal.notes-marked, the run summary's seal.summary-written,
  // supersede.between (a release between its event and its dropped record), installed.lane-swapping (installed.ts),
  // lane.briefs-published (a lane publish between its briefs and its header), lane.version-appended (a workspace lane
  // save between its version and its directory), lane.rename-published (a rename between its new and old directories)
  assert.deepEqual(CRASHPOINTS.filter((p) => p.package.startsWith('packages/')).map((p) => p.point),
    ['seal.wrapping', 'seal.notes-marked', 'seal.summary-written', 'supersede.between', 'installed.lane-swapping', 'lane.briefs-published', 'lane.version-appended', 'lane.rename-published']);
});

test('wire error encoding preserves raw extra and omits absent fields', () => {
  const h = new PfError('MEM-503', 'down', new GoRawJSON('{"a":1}'));
  const e = new PfError('CORE-404', 'no such work item');
  assert.equal(envelopeLine(h.toAPIError()), '{"code":"MEM-503","detail":"down","extra":{"a":1}}\n');
  assert.equal(envelopeLine(e.toAPIError()), '{"code":"CORE-404","detail":"no such work item"}\n');
  assert.equal(envelopeLine({ code: 'X', detail: '', extra: new GoRawJSON('') }), '{"code":"X"}\n');
  assert.equal(envelopeLine({ code: 'X', extra: null }), '{"code":"X","extra":null}\n');
  assert.equal(envelopeLine({ code: 'X', extra: new GoRawJSON('{ "z": 9007199254740993, "a": "<" }') }),
    '{"code":"X","extra":{"z":9007199254740993,"a":"\\u003c"}}\n');
});
