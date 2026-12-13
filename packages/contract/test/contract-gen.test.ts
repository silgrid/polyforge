// The generated contract (src/contract/gen/: the Go AIHub's wire types and the
// error codes) is exactly what scripts/gen-contract.ts makes of conformance/
// today, and agrees with its sources: a schema, layout or error code changed in
// conformance/ without regenerating is red here (conformance/schema and the
// tables are frozen from the dev.28 Go export: their Go writers,
// conformance/go/{schemagen,contracttables}, went with the Go pf, polyforge#286
// GS). The hand-maintained rest (cli, protocol, crash points, PF_* names,
// dev.30 ROUTES) is checked for its own consistency.

import { EnvVar, GoRawJSON, PfError } from '../../kernel/src/index.ts';
import { envelopeLine } from '../index.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CRASHPOINTS, CRASH_ENV, ERROR_CODES, ERROR_CODE_TABLE, PF_ENV, PfEnv, api, cli, marshal, protocol,
  type GoField, type GoType,
} from '../src/contract/index.ts';
import { generate, repoRoot, stale } from '../scripts/gen-contract.ts';

const readJSON = (rel: string) => JSON.parse(readFileSync(join(repoRoot, rel), 'utf8'));

test('src/contract/gen/ is current (node packages/contract/scripts/gen-contract.ts regenerates it)', () => {
  assert.deepEqual(stale(generate()), []);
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
  assert.equal(files.length, 95);
});

test('the hand-maintained cli and protocol: every exported interface has its struct descriptor of the same Go name', () => {
  let n = 0;
  for (const [mod, ns] of [['cli', cli], ['protocol', protocol]] as const) {
    for (const [name, v] of Object.entries(ns)) {
      const t = v as GoType;
      if (typeof t !== 'object' || t === null || t.kind !== 'struct') continue;
      // the Go name, its package dropped when it is the module's own ("modelhealth.Cell" is cli.ModelhealthCell)
      assert.equal(t.name!.replace(`${mod}.`, '').replace('.', '').toLowerCase(), name.toLowerCase(), `${mod}.${name} is ${t.name}`);
      const names = (t.fields!() as readonly GoField[]).map((f) => f.name);
      assert.equal(new Set(names).size, names.length, `${mod}.${name}: a field twice`);
      n++;
    }
  }
  assert.equal(n, 63, 'cli 30 + protocol 33');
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

test('error codes: the 41 of error-codes.json, DAEMON-* included', () => {
  const doc = readJSON('conformance/schema/error-codes.json');
  assert.equal(ERROR_CODE_TABLE.length, 41);
  assert.deepEqual(
    ERROR_CODE_TABLE.map((c) => [c.code, c.name, c.family, c.httpStatus]),
    doc.codes.map((c: any) => [c.code, c.name, c.family, c.http_status]),
  );
  assert.equal(ERROR_CODES.ErrDaemonForbidden, 'DAEMON-403');
  assert.ok(ERROR_CODE_TABLE.filter((c) => c.family === 'DAEMON').length >= 12);
});

test('crash points: the 31 the Go pf named, 21 the TS rewrite kept (plan-test §1.3, less the retired automatic reply), and the TS-only ones since', () => {
  assert.equal(CRASH_ENV, 'PF_CRASH_AT');
  assert.equal(CRASHPOINTS.length, 35);
  assert.equal(new Set(CRASHPOINTS.map((p) => p.point)).size, 35, 'no point twice');
  // the TS-only points: seal.wrapping (the done close's two session ends), the run
  // notes' seal.notes-marked, the run summary's seal.summary-written,
  // supersede.between (a release between its event and its dropped record), installed.lane-swapping (installed.ts)
  assert.deepEqual(CRASHPOINTS.filter((p) => p.package.startsWith('packages/')).map((p) => p.point),
    ['seal.wrapping', 'seal.notes-marked', 'seal.summary-written', 'supersede.between', 'installed.lane-swapping']);
  const ts = CRASHPOINTS.filter((p) => p.ts && !p.package.startsWith('packages/'));
  assert.equal(ts.length, 20);
  const by = (pre: string) => ts.filter((p) => p.package.endsWith(pre)).length;
  assert.deepEqual([by('/driver'), by('/runtime'), by('/daemon'), by('/cli'), by('/cellcfg')], [4, 11, 1, 2, 2]);
});

test('PF_* names: each once, as constants, with their dev.28 Go file:line sites', () => {
  assert.equal(new Set(PF_ENV.map((v) => v.name)).size, PF_ENV.length);
  assert.deepEqual(Object.keys(PfEnv), PF_ENV.map((v) => v.name));
  for (const [k, v] of Object.entries(PfEnv)) assert.equal(k, v);
  for (const v of PF_ENV) for (const s of v.sites) assert.match(s.site, /^(internal|cmd)\/.+:\d+$/);
});

test('EnvVar is the contract switch', { timeout: 5_000 }, () => {
  assert.equal(EnvVar, CRASH_ENV);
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
