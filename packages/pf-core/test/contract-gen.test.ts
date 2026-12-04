// The generated contract (src/contract/gen/) is exactly what
// scripts/gen-contract.ts makes of conformance/ today, and agrees with its
// sources: a schema, layout, error code, crash point, route or PF_* name
// changed in conformance/ without regenerating is red here (conformance/schema
// and the tables are frozen from the dev.28 Go pf: their Go writers,
// conformance/go/{schemagen,contracttables}, went with it, polyforge#286 GS).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CRASHPOINTS, CRASH_ENV, ERROR_CODES, ERROR_CODE_TABLE, PF_ENV, PfEnv, UDS_ROUTES, api, cli, marshal, protocol,
  type GoField, type GoType,
} from '../src/contract/index.ts';
import { generate, repoRoot, stale } from '../scripts/gen-contract.ts';

const readJSON = (rel: string) => JSON.parse(readFileSync(join(repoRoot, rel), 'utf8'));
const modules = { api, cli, protocol } as const;

test('src/contract/gen/ is current (node packages/pf-core/scripts/gen-contract.ts regenerates it)', () => {
  assert.deepEqual(stale(generate()), []);
});

test('one interface and descriptor per schema file, fields in go-layout.json order with its tag options', () => {
  const layout = readJSON('conformance/tables/go-layout.json').types;
  let n = 0;
  for (const g of ['api', 'cli', 'protocol'] as const) {
    const files = readdirSync(join(repoRoot, 'conformance', 'schema', g));
    assert.equal(modules[g].TYPE_COUNT, files.length, g);
    for (const f of files) {
      const name = f.replace(/\.schema\.json$/, '').split('.').map((p) => p[0]!.toUpperCase() + p.slice(1)).join('');
      const t = (modules[g] as Record<string, unknown>)[name] as GoType;
      assert.equal(t?.kind, 'struct', `${g}.${name}`);
      const fields = t.fields!() as readonly GoField[];
      const want = layout[`${g}/${f}`].fields;
      assert.deepEqual(
        fields.map((x) => [x.name, Boolean(x.omitempty), Boolean(x.omitzero), Boolean(x.string)]),
        want.map((x: any) => [x.name, Boolean(x.omitempty), Boolean(x.omitzero), Boolean(x.string)]),
        `${g}/${f}`,
      );
      n++;
    }
  }
  assert.equal(n, 129);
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

test("every type's zero value, encoded from its descriptor, validates against its schema (descriptor and schema agree)", () => {
  for (const g of ['api', 'cli', 'protocol'] as const) {
    for (const f of readdirSync(join(repoRoot, 'conformance', 'schema', g))) {
      const schema = readJSON(`conformance/schema/${g}/${f}`);
      const name = f.replace(/\.schema\.json$/, '').split('.').map((p) => p[0]!.toUpperCase() + p.slice(1)).join('');
      const t = (modules[g] as Record<string, unknown>)[name] as GoType;
      const errs: string[] = [];
      validate(schema, JSON.parse(marshal(t, {})), schema.$id, name, errs);
      assert.deepEqual(errs, [], `${g}/${f}`);
    }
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

test('crash points: the 31 of crashpoints.json, 21 families the TS rewrite keeps (plan-test §1.3)', () => {
  const doc = readJSON('conformance/schema/crashpoints.json');
  assert.equal(CRASH_ENV, 'PF_CRASH_AT');
  assert.deepEqual(CRASHPOINTS.map((p) => p.point), doc.points.map((p: any) => p.point));
  const ts = CRASHPOINTS.filter((p) => p.ts);
  assert.equal(ts.length, 21);
  const by = (pre: string) => ts.filter((p) => p.package.endsWith(pre)).length;
  assert.deepEqual([by('/driver'), by('/runtime'), by('/daemon'), by('/cli'), by('/cellcfg')], [5, 11, 1, 2, 2]);
});

test('UDS routes and PF_* names: the Go-extracted tables, with their file:line sites', () => {
  const routes = readJSON('conformance/tables/uds-routes.json').routes;
  assert.deepEqual(
    UDS_ROUTES.map((r) => [r.layer, r.method, r.path, r.pattern, r.handler, r.site]),
    routes.map((r: any) => [r.layer, r.method, r.path, r.pattern, r.handler, r.site]),
  );
  assert.ok(UDS_ROUTES.some((r) => r.layer === 'cell' && r.pattern === 'POST /step/call'));
  for (const r of UDS_ROUTES) assert.match(r.site, /^internal\/polyforge\/daemon\/[a-z_]+\.go:\d+$/);
  const env = readJSON('conformance/tables/pf-env.json').vars;
  assert.deepEqual(PF_ENV.map((v) => [v.name, v.prefix, v.sites.map((s) => s.site + ' ' + s.role)]), env.map((v: any) => [v.name, Boolean(v.prefix), v.sites.map((s: any) => s.site + ' ' + s.role)]));
  assert.deepEqual(Object.keys(PfEnv), env.map((v: any) => v.name));
  for (const v of PF_ENV) for (const s of v.sites) assert.match(s.site, /^(internal|cmd)\/.+:\d+$/);
});
