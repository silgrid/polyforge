// envdecl.ts — a repository's environment declarations: `.polyforge/envs/<name>.json`, format pf-env/1. The file
// says only how an environment is deployed, checked and torn down and which variables and credentials it needs, by
// name; where it deploys to and the keys stay on the host. checkEnvDecl is the one judge: pf doctor reads it, and the
// hand-off gate's Python copy (workflows/_shared/scripts/pfstep/envdecl.py) must answer the same, which
// conformance/tables/env-decl-vectors.json pins for both.
//
// A declaration is refused whole (fail closed), naming the field: a key or a value pf-env/1 does not know, or a
// secret-shaped literal anywhere in it (the secretpat list). An address-shaped literal — an IP, a URL's host, a
// user@host, a home path — is only a warning: a command may legitimately name one, and loopback is never one. Neither
// message repeats the literal, so a report never spreads what it found.

import { PATTERNS } from '../secretpat/index.ts';

/** Where a repository keeps its environment declarations, from its root. */
export const EnvDeclDir = '.polyforge/envs';
export const EnvDeclFormat = 'pf-env/1';
export const EnvDeclMaxBytes = 65536;

export const envKinds = ['personal', 'shared', 'production'] as const;
export type EnvKind = (typeof envKinds)[number];

export interface EnvStep {
  run: string;
  timeout_minutes: number;
}
export interface EnvNamed {
  name: string;
  purpose: string;
}
export interface EnvDecl {
  format: string;
  kind: EnvKind;
  deploy: EnvStep;
  health?: EnvStep;
  teardown?: { run: string };
  e2e?: EnvStep;
  vars: EnvNamed[];
  credentials: EnvNamed[];
  requires?: string[];
}

/** One declaration judged: decl only when nothing refuses it; warnings either way. */
export interface EnvDeclCheck {
  decl?: EnvDecl;
  problems: string[];
  warnings: string[];
}

/** The environment's name, from its file name `<name>.json` (the capability id rule). */
export const envNameRe = /^[a-z][a-z0-9-]{0,39}$/;
const valueNameRe = /^[A-Z][A-Z0-9_]{1,63}$/;
const capabilityRe = /^[a-z][a-z0-9-]{0,39}$/;
const topKeys = ['format', 'kind', 'deploy', 'health', 'teardown', 'e2e', 'vars', 'credentials', 'requires'];
const maxEntries = 100;
const maxMinutes = 1440;

// A digest names content, not a key: without this, every image pinned by digest would read as a hex64 secret.
const digestRe = /sha256:[0-9a-fA-F]{64}(?![0-9A-Za-z_])/g;

/** The first secret shape text carries ('' when none). */
export function secretShape(text: string): string {
  const t = text.replace(digestRe, 'sha256:');
  for (const p of PATTERNS) if (p.re.test(t)) return p.name;
  return '';
}

const H = '[0-9A-Fa-f]{1,4}';
const octet = '(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])';
// The expressions use only ASCII classes and look-arounds, so Python's re (re.ASCII) reads them the same.
const addressShapes: readonly (readonly [string, RegExp, (m: RegExpExecArray) => boolean])[] = [
  ['ip address', new RegExp(`(?<![0-9A-Za-z.])${octet}(?:\\.${octet}){3}(?![0-9A-Za-z]|\\.[0-9A-Za-z])`, 'g'),
    (m) => !m[0].startsWith('127.') && m[0] !== '0.0.0.0'],
  ['ip address', new RegExp(`(?<![0-9A-Za-z:])(?:${H}(?::${H}){7}|${H}(?::${H}){0,5}::${H}(?::${H}){0,5}|${H}(?::${H}){1,6}::|::${H}(?::${H}){1,6})(?![0-9A-Za-z:])`, 'g'),
    () => true],
  ['url host', /(?<![0-9A-Za-z_])[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^\/\t\n\f\r @]*@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)/g,
    (m) => !loopback(m[1]!)],
  ['user@host', /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![A-Za-z0-9-])/g,
    (m) => !loopback(m[1]!)],
  ['home path', /(?<![A-Za-z0-9_.~$\/-])\/(?:home|Users)\/[A-Za-z0-9_.-]+/g, () => true],
];

function loopback(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h.startsWith('127.') || h === '0.0.0.0' || h === '[::1]';
}

/** The address shapes text carries, each once, in the list's order. */
export function addressShapesOf(text: string): string[] {
  const out: string[] = [];
  for (const [kind, re, counts] of addressShapes) {
    if (out.includes(kind)) continue;
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      if (counts(m)) {
        out.push(kind);
        break;
      }
    }
  }
  return out;
}

class Refusal extends Error {}
const refuse = (field: string, why: string): never => {
  throw new Refusal(`${field}: ${why}`);
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const codePoints = (s: string): number => [...s].length;
const blank = (s: string): boolean => /^[\t\n\v\f\r ]*$/.test(s);

function fields(v: unknown, field: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isObject(v)) return refuse(field === '' ? 'declaration' : field, 'want an object');
  const known = [...required, ...optional];
  const unknown = Object.keys(v).filter((k) => !known.includes(k)).sort();
  const sub = (k: string) => (field === '' ? k : `${field}.${k}`);
  if (unknown.length > 0) return refuse(sub(unknown[0]!), `unknown key (want ${known.join(', ')})`);
  for (const k of required) if (!Object.hasOwn(v, k)) refuse(sub(k), 'missing');
  return v;
}

function command(v: unknown, field: string): string {
  if (typeof v !== 'string' || blank(v) || codePoints(v) > 4000 || v.includes('\0')) return refuse(field, 'want a command of 1–4000 characters');
  return v;
}

function minutes(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > maxMinutes) return refuse(field, `want a whole number of minutes, 1–${maxMinutes}`);
  return v;
}

function step(v: unknown, field: string): EnvStep {
  const o = fields(v, field, ['run', 'timeout_minutes']);
  return { run: command(o.run, `${field}.run`), timeout_minutes: minutes(o.timeout_minutes, `${field}.timeout_minutes`) };
}

function list(v: unknown, field: string): unknown[] {
  if (!Array.isArray(v) || v.length > maxEntries) return refuse(field, `want a list of at most ${maxEntries} entries`);
  return v;
}

function named(v: unknown, field: string, seen: Set<string>): EnvNamed[] {
  return list(v, field).map((item, i) => {
    const at = `${field}[${i}]`;
    const o = fields(item, at, ['name', 'purpose']);
    if (typeof o.name !== 'string' || !valueNameRe.test(o.name)) refuse(`${at}.name`, 'want ^[A-Z][A-Z0-9_]{1,63}$');
    const name = o.name as string;
    if (seen.has(name)) refuse(`${at}.name`, `${name} is declared twice (vars and credentials share one name space)`);
    seen.add(name);
    const p = o.purpose;
    if (typeof p !== 'string' || blank(p) || codePoints(p) > 200 || /[\x00-\x1f\x7f]/.test(p)) refuse(`${at}.purpose`, 'want one line of 1–200 characters');
    return { name, purpose: p as string };
  });
}

function shape(doc: unknown): EnvDecl {
  const o = fields(doc, '', ['format', 'kind', 'deploy', 'vars', 'credentials'], ['health', 'teardown', 'e2e', 'requires']);
  if (o.format !== EnvDeclFormat) refuse('format', `want "${EnvDeclFormat}"`);
  if (typeof o.kind !== 'string' || !(envKinds as readonly string[]).includes(o.kind)) refuse('kind', 'want personal, shared or production');
  const kind = o.kind as EnvKind;
  const decl: EnvDecl = { format: EnvDeclFormat, kind, deploy: step(o.deploy, 'deploy'), vars: [], credentials: [] };
  if (Object.hasOwn(o, 'health')) decl.health = step(o.health, 'health');
  if (Object.hasOwn(o, 'teardown')) decl.teardown = { run: command(fields(o.teardown, 'teardown', ['run']).run, 'teardown.run') };
  if (Object.hasOwn(o, 'e2e')) {
    if (kind !== 'shared') refuse('e2e', 'only a shared environment runs e2e');
    decl.e2e = step(o.e2e, 'e2e');
  }
  const seen = new Set<string>();
  decl.vars = named(o.vars, 'vars', seen);
  decl.credentials = named(o.credentials, 'credentials', seen);
  if (Object.hasOwn(o, 'requires')) {
    const caps = new Set<string>();
    decl.requires = list(o.requires, 'requires').map((c, i) => {
      if (typeof c !== 'string' || !capabilityRe.test(c)) refuse(`requires[${i}]`, 'want a capability id, ^[a-z][a-z0-9-]{0,39}$');
      if (caps.has(c as string)) refuse(`requires[${i}]`, `${c as string} is listed twice`);
      caps.add(c as string);
      return c as string;
    });
  }
  return decl;
}

/** Every string of doc (object keys too), with its field path, objects walked in sorted key order. */
function strings(v: unknown, at: string, out: [string, string][]): void {
  if (typeof v === 'string') out.push([at, v]);
  else if (Array.isArray(v)) v.forEach((x, i) => strings(x, `${at}[${i}]`, out));
  else if (isObject(v)) {
    for (const k of Object.keys(v).sort()) {
      const sub = at === '' ? k : `${at}.${k}`;
      out.push([sub, k]);
      strings(v[k], sub, out);
    }
  }
}

/**
 * checkEnvDecl judges one declaration's text: problems (each refuses it) come first for secret-shaped literals, one
 * per field, then the first shape defect; warnings name each field carrying an address-shaped literal.
 */
export function checkEnvDecl(text: string): EnvDeclCheck {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (Buffer.byteLength(text, 'utf8') > EnvDeclMaxBytes) {
    const s = secretShape(text);
    if (s !== '') problems.push(`declaration: carries a secret-shaped literal (${s}): keep the value on the host and declare only its name`);
    problems.push(`declaration: larger than ${EnvDeclMaxBytes} bytes`);
    return { problems, warnings };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    const s = secretShape(text);
    if (s !== '') problems.push(`declaration: carries a secret-shaped literal (${s}): keep the value on the host and declare only its name`);
    problems.push('declaration: not valid JSON');
    return { problems, warnings };
  }
  const all: [string, string][] = [];
  strings(doc, '', all);
  const keyed = new Set<string>();
  for (const [at, s] of all) {
    const field = at === '' ? 'declaration' : at;
    const shape_ = secretShape(s);
    if (shape_ !== '' && !keyed.has(field)) {
      keyed.add(field);
      problems.push(`${field}: carries a secret-shaped literal (${shape_}): keep the value on the host and declare only its name`);
    }
  }
  if (problems.length === 0) {
    // a value JSON.parse dropped (a repeated key) is still in the file
    const s = secretShape(text);
    if (s !== '') problems.push(`declaration: carries a secret-shaped literal (${s}): keep the value on the host and declare only its name`);
  }
  const warned = new Set<string>();
  for (const [at, s] of all) {
    const field = at === '' ? 'declaration' : at;
    const kinds = addressShapesOf(s);
    if (kinds.length === 0 || warned.has(field)) continue;
    warned.add(field);
    warnings.push(`${field}: an address-shaped literal (${kinds.join(', ')}): name a variable and keep the value on the host`);
  }
  let decl: EnvDecl | undefined;
  try {
    decl = shape(doc);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    problems.push(e.message);
  }
  return problems.length === 0 && decl !== undefined ? { decl, problems, warnings } : { problems, warnings };
}

/** The environment's name from a declaration file's base name, or why it is no declaration's name. */
export function envNameOf(file: string): { name: string } | { problem: string } {
  if (!file.endsWith('.json')) return { problem: 'not a declaration: a declaration is <name>.json' };
  const name = file.slice(0, -'.json'.length);
  if (!envNameRe.test(name)) return { problem: `the name ${JSON.stringify(name)} wants ^[a-z][a-z0-9-]{0,39}$` };
  return { name };
}
