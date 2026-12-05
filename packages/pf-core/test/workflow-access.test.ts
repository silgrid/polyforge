// The lane key `access` (polyforge#286 dev.31 AUTH-STEP-KEY; auth-model §4.1): a step's and `defaults`' optional
// map of files, network and deny. The loader judges it against the registry (WFC-112 for a session-only key with its
// rewrite, an unknown key or a bad value) and composes each step's access key by key from the nearest layer that
// declares it — the step's own, else defaults.access, else nothing (the built-in default is the compiler's). A lane
// that declares no access loads exactly as before: every step's access is undefined.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load, type LoadResult } from '../src/workflow/load.ts';
import { CodeInvalidValue, CodeLaneFile, ContractVersion } from '../src/workflow/contract.ts';
import { registryDump } from './workflow/registry-render.ts';

const T = { timeout: 30_000 };

/** loadLane writes a lane `demo` (its header, then front) with a definition for every id given, and loads it. */
function loadLane(front: string, ids: string[] = ['x']): LoadResult {
  const root = mkdtempSync(join(tmpdir(), 'pf-core-access-'));
  try {
    const dir = join(root, 'demo');
    mkdirSync(join(dir, 'steps'), { recursive: true });
    writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: demo\ndescription: test lane demo\n${front}`);
    for (const id of ids) writeFileSync(join(dir, 'steps', id + '.md'), `---\nname: ${id}\ndescription: test definition ${id}\n---\n\nRun ${id}.\n`);
    return load(dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The one-step lane with the step's access written as yaml (an inline mapping). */
const stepAccess = (access: string) => loadLane(`steps:\n  - id: x\n    access: ${access}\n`);

/** defects as `code path: message` lines. */
const defects = (r: LoadResult) => r.errors.map(e => `${e.code} ${e.path}: ${e.message}`);

test('a lane without access: every step and the defaults carry none', T, () => {
  const r = loadLane('defaults:\n  model_candidates: [claude:claude-opus-5-5]\nsteps:\n  - id: x\n  - id: y\n', ['x', 'y']);
  assert.deepEqual(defects(r), []);
  assert.equal(r.lane!.defaults!.access, undefined);
  for (const s of r.lane!.steps) assert.equal(s.access, undefined, s.id);
});

test("a step's own access: the keys it declares, deny's actions as written (a cmd: glob trimmed, its blanks folded)", T, () => {
  const r = stepAccess('{files: read-only, deny: [push, "cmd:  docker \\t push   *  ", destructive]}');
  assert.deepEqual(defects(r), []);
  assert.deepEqual(r.lane!.steps[0]!.access, { files: 'read-only', deny: ['push', 'cmd:docker push *', 'destructive'] });
  assert.deepEqual(stepAccess('{network: off}').lane!.steps[0]!.access, { network: 'off' });
  assert.deepEqual(stepAccess('{files: workspace, network: open}').lane!.steps[0]!.access, { files: 'workspace', network: 'open' });
});

test('an access declaring no key, here and in defaults, is no access', T, () => {
  const r = loadLane('defaults:\n  access: {}\nsteps:\n  - id: x\n    access: {}\n');
  assert.deepEqual(defects(r), []);
  assert.equal(r.lane!.steps[0]!.access, undefined);
  assert.deepEqual(r.lane!.defaults!.access, {});
});

test('composition: each key from the nearest layer that declares it; deny is one layer\'s list, never merged', T, () => {
  const r = loadLane(
    'defaults:\n  access: {network: open, deny: [install]}\nsteps:\n' +
    '  - id: a\n' +
    '  - id: b\n    access: {deny: ["cmd:docker push *"]}\n' +
    '  - id: c\n    access: {deny: []}\n' +
    '  - id: d\n    access: {network: off, files: workspace}\n',
    ['a', 'b', 'c', 'd']);
  assert.deepEqual(defects(r), []);
  assert.deepEqual(r.lane!.defaults!.access, { network: 'open', deny: ['install'] });
  const got = Object.fromEntries(r.lane!.steps.map(s => [s.id, s.access]));
  assert.deepEqual(got, {
    a: { network: 'open', deny: ['install'] },
    b: { network: 'open', deny: ['cmd:docker push *'] },
    c: { network: 'open', deny: [] },
    d: { files: 'workspace', network: 'off', deny: ['install'] },
  });
});

test('autonomy, confirm and enforce are a session\'s: WFC-112 with the rewrite, at the step and in defaults', T, () => {
  const r = loadLane('defaults:\n  access: {confirm: [push]}\nsteps:\n  - id: x\n    access: {autonomy: ask, enforce: hard, files: read-only}\n');
  assert.deepEqual(defects(r), [
    `${CodeInvalidValue} defaults.access.confirm: confirm is a session's key, not a step's: a step runs unattended and nobody answers a confirmation — move its actions to deny, or delete it`,
    `${CodeInvalidValue} steps[0](x).access.autonomy: autonomy is a session's key, not a step's: a step runs unattended and asks nobody before it acts — delete it (to keep a step from an action, list the action in deny)`,
    `${CodeInvalidValue} steps[0](x).access.enforce: enforce is a session's key, not a step's: a step has no hard isolation (the isolated worker runs no shell, and a step needs one) — delete it; files and network hold a step's file and web tools only`,
  ]);
  // the keys the loader takes still compose
  assert.deepEqual(r.lane!.steps[0]!.access, { files: 'read-only' });
});

test('an unknown access key is WFC-112 naming the keys a step takes', T, () => {
  assert.deepEqual(defects(stepAccess('{paths: [repos]}')), [
    `${CodeInvalidValue} steps[0](x).access.paths: "paths" is not an access key (a step's access takes files, network and deny)`,
  ]);
});

test('bad values are WFC-112, each at its path; a duplicate key is WFC-110', T, () => {
  assert.deepEqual(defects(stepAccess('[files]')), [`${CodeInvalidValue} steps[0](x).access: want a mapping of files, network and deny`]);
  assert.deepEqual(defects(stepAccess('{files: everywhere}')), [`${CodeInvalidValue} steps[0](x).access.files: "everywhere" is not a files scope (want any, workspace or read-only)`]);
  assert.deepEqual(defects(stepAccess('{network: closed}')), [`${CodeInvalidValue} steps[0](x).access.network: "closed" is not a network value (want open or off)`]);
  assert.deepEqual(defects(stepAccess('{network: true}')), [`${CodeInvalidValue} steps[0](x).access.network: want a string`]);
  assert.deepEqual(defects(stepAccess('{deny: push}')), [`${CodeInvalidValue} steps[0](x).access.deny: want a list of actions`]);
  assert.deepEqual(defects(stepAccess('{deny: [rm, "cmd:", "cmd:  ", "cmd:a\\u0001b", push, push, "cmd:git push", "cmd:git  push"]}')), [
    `${CodeInvalidValue} steps[0](x).access.deny[0]: "rm" is not an action (want push, destructive, install or cmd:<glob>)`,
    `${CodeInvalidValue} steps[0](x).access.deny[1]: "cmd:" names no command (cmd:<glob>, e.g. cmd:docker push *)`,
    `${CodeInvalidValue} steps[0](x).access.deny[2]: "cmd:  " names no command (cmd:<glob>, e.g. cmd:docker push *)`,
    `${CodeInvalidValue} steps[0](x).access.deny[3]: "cmd:a\\x01b": a cmd: glob holds no control character`,
    `${CodeInvalidValue} steps[0](x).access.deny[5]: action "push" is listed twice`,
    `${CodeInvalidValue} steps[0](x).access.deny[7]: action "cmd:git push" is listed twice`,
  ]);
  const dup = loadLane('steps:\n  - id: x\n    access:\n      files: any\n      files: workspace\n');
  assert.deepEqual(defects(dup), [`${CodeLaneFile} steps[0](x).access.files: duplicate key`]);
});

test('the registry carries access: a step key, a defaults key and its own key set with the closed values', T, () => {
  const dump = registryDump();
  for (const want of ['\n[access keys]\ndeny: ', '\naccess.files: read-only\n', '\naccess.network: open\n', '\naccess.deny: destructive\n']) {
    assert.ok(dump.includes(want), `the registry dump lacks ${JSON.stringify(want)}`);
  }
  const section = (name: string) => dump.slice(dump.indexOf(`[${name} keys]`)).split('\n\n')[0]!;
  assert.match(section('step'), /\naccess: map \{files, network, deny\}/);
  assert.match(section('defaults'), /\naccess: map \{files, network, deny\}/);
});
