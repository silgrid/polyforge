import { DefaultKey } from '@polyforge/kernel';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { after } from 'node:test';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultTierName, isPlaceholder, PlaceholderPrefix, missingTaskModelsError, normalizeModels, taskModels, TaskKey, type Catalog } from '@polyforge/settings';
import { FileName, loadWorkspaceYAML, type WorkspaceConfig } from '../src/config/wsyaml.ts';
type Obj<T> = Record<string, T>;

function mapOf<T>(o: Obj<T>): Map<string, T> {
  return new Map(Object.entries(o));
}

function map2<T>(o: Obj<Obj<T>>): Map<string, Map<string, T>> {
  return new Map(Object.entries(o).map(([k, v]) => [k, mapOf(v)]));
}
function cfgOf(o: { models?: Obj<Obj<string[]>>; tiers?: Obj<Obj<string[]>>; params?: Obj<Obj<Obj<string>>> } = {}): WorkspaceConfig {
  return {
    models: o.models ? map2(o.models) : null,
    skip: null,
    by: null,
    params: o.params ? new Map(Object.entries(o.params).map(([p, v]) => [p, map2(v)])) : null,
    tiers: o.tiers ? map2(o.tiers) : null,
  };
}

/** Go's models(project, entry). */
function models(project: string, entry: Obj<string[]>): WorkspaceConfig {
  return cfgOf({ models: { [project]: entry } });
}

const cat = (o: Obj<string[]>): Map<string, string[]> => mapOf(o);
function writeYaml(content: string): string {
  const ws = mkdtempSync(join(tmpdir(), 'compose-ws-'));
  after(() => rmSync(ws, { recursive: true, force: true }));
  writeFileSync(join(ws, FileName), content, { mode: 0o600 });
  return ws;
}

/** Load's refusal text ("" when it loads). */
function loadErr(ws: string): string {
  try {
    loadWorkspaceYAML(ws);
    return '';
  } catch (e) {
    return (e as Error).message;
  }
}
const errText = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};
test('TestNormalizeModels', () => {
  assert.deepStrictEqual(normalizeModels([' pi:a/x ', 'claude: claude-opus-5-5']), ['pi:a/x', 'claude:claude-opus-5-5']);
  assert.deepStrictEqual(normalizeModels(['pi:a/x:low', 'pi:a/x : high', 'pi:a/x']), ['pi:a/x:low', 'pi:a/x:high', 'pi:a/x'], 'effort chain');
  const cases: Obj<[string[] | null, string]> = {
    'empty list': [null, 'models list is empty'],
    'empty id': [['pi:a', ''], 'empty candidate'],
    'blank id': [['pi:a', '  '], 'empty candidate'],
    duplicate: [['pi:a', 'pi:b', ' pi: a'], 'repeats "pi:a"'],
    'no prefix': [['example-gateway/model-a'], '"example-gateway/model-a" needs a harness prefix (pi:… or claude:…)'],
    'unknown prefix': [['codex:gpt-6'], 'unknown harness prefix "codex"'],
    'empty model': [['claude:'], 'names no model'],
    'claude effort': [['pi:a:off', 'claude:m:off'], 'effort "off" is not accepted by claude'],
    'effort dup': [['pi:a:high', 'pi: a : high'], 'repeats "pi:a:high"'],
  };
  for (const [name, [input, want]] of Object.entries(cases)) {
    const msg = errText(() => normalizeModels(input));
    assert.ok(msg !== '' && msg.includes(want), `${name}: err ${msg}, want ${want}`);
  }
  // the whole texts (Go's fmt.Errorf), beyond the Go test's substrings
  assert.equal(errText(() => normalizeModels([])), 'models list is empty');
  assert.equal(errText(() => normalizeModels(['pi:a', ' '])), 'models list has an empty candidate');
  assert.equal(errText(() => normalizeModels(['pi:a', 'pi: a'])), 'models list repeats "pi:a"');
});

test('TestTiersSection', async (t) => {
  const cfg = loadWorkspaceYAML(writeYaml('tiers:\n  e2e:\n    cheap: { models: ["pi:prov/glm"] }\n    mid: { models: [] }\n'));
  assert.ok(cfg !== null);
  assert.deepStrictEqual(cfg.tiers?.get('e2e')?.get('cheap'), ['pi:prov/glm']);
  assert.deepStrictEqual(cfg.tiers?.get('e2e')?.get('mid'), [], 'a declared-empty tier list governs');
  for (const c of [
    { name: 'not a mapping', yaml: 'tiers: [a]\n', needle: 'tiers: must be a mapping' },
    { name: 'empty project entry', yaml: 'tiers:\n  e2e:\n', needle: 'tiers.e2e: entry is empty' },
    { name: 'a bare list', yaml: 'tiers:\n  e2e:\n    cheap: [pi:a]\n', needle: 'tiers.e2e.cheap: must be `{ models: [...] }`' },
    { name: 'another key', yaml: 'tiers:\n  e2e:\n    cheap: { models: [pi:a], attrs: { x: 1 } }\n', needle: 'tiers.e2e.cheap.attrs: not allowed' },
    { name: 'no models', yaml: 'tiers:\n  e2e:\n    cheap: {}\n', needle: 'tiers.e2e.cheap: entry is empty' },
    { name: 'an unprefixed candidate', yaml: 'tiers:\n  e2e:\n    cheap: { models: [glm] }\n', needle: 'tiers.e2e.cheap.models[0]' },
  ]) {
    await t.test(c.name, () => {
      const msg = loadErr(writeYaml(c.yaml));
      assert.ok(msg !== '' && msg.includes(c.needle), `want a refusal naming ${c.needle}, got ${msg}`);
    });
  }
});

test('placeholder prefixes are recognized only on valid model names', () => {
  assert.ok(isPlaceholder('pi:example-gateway/model-a'));
  assert.ok(isPlaceholder('claude:example-x'));
  assert.ok(!isPlaceholder('pi:prov/example-not-a-prefix'));
  assert.ok(!isPlaceholder('nope'));
  assert.equal(PlaceholderPrefix, 'example-');
});
test('TestLoadTaskKeyIsRecognized', () => {
  const cfg = loadWorkspaceYAML(writeYaml('steps:\n  e2e:\n    task: { models: [pi:a, claude:b] }\n'));
  assert.ok(cfg !== null, 'steps.<p>.task must load');
  assert.deepStrictEqual(cfg.models?.get('e2e')?.get(TaskKey), ['pi:a', 'claude:b']);
});

test('TestLoadTaskKeyRefusesNonModelKeys', () => {
  for (const [name, entry] of Object.entries({
    max_tokens: 'task: { models: [pi:a], max_tokens: 5 }',
    max_duration: 'task: { models: [pi:a], max_duration: 2h }',
  })) {
    const msg = loadErr(writeYaml('steps:\n  e2e:\n    ' + entry + '\n'));
    assert.ok(msg !== '', `${name}: a non-models key under steps.e2e.task must be refused`);
    assert.ok(msg.includes('steps.e2e.task.'), `${name}: refusal must name the offending key; got ${msg}`);
  }
});

test('TestTaskModelsPrecedence', () => {
  const cfg = cfgOf({ models: {
    both: { [TaskKey]: ['pi:task'], [DefaultKey]: ['pi:default'] },
    default: { [DefaultKey]: ['pi:default'] },
    neither: { code: ['pi:code'] },
  } });
  assert.deepStrictEqual(taskModels(cfg, 'both', null), { list: ['pi:task'], from: 'steps.both.task.models' });
  assert.deepStrictEqual(taskModels(cfg, 'default', null), { list: ['pi:default'], from: 'steps.default.default.models' });
  assert.deepStrictEqual(taskModels(cfg, 'neither', null), { list: null, from: '' });
  const empty = cfgOf({ models: { p: { [TaskKey]: [], [DefaultKey]: ['pi:default'] } } });
  assert.deepStrictEqual(taskModels(empty, 'p', null), { list: [], from: 'steps.p.task.models' }, 'present-empty task list must govern');
  assert.deepStrictEqual(taskModels(null, 'p', null), { list: null, from: '' }, 'nil config');
});

test('TestMissingTaskModelsErrorNamesBothKeys', () => {
  const err = missingTaskModelsError('demo');
  assert.ok(err instanceof Error);
  for (const want of ['demo', 'steps.demo.task.models', 'steps.demo.default.models']) assert.ok(err.message.includes(want), `refusal must name ${want}; got ${err.message}`);
  // the whole text (Go's fmt.Errorf)
  assert.equal(err.message, 'task model candidates for project "demo" are not configured: set steps.demo.task.models or fall back to steps.demo.default.models or the Host catalog\'s step_tiers.default (`pf config set step_tiers.default \'["<harness>:<model>"]\' --host`; there is no default model)');
});
test('task candidates use the catalog default', () => {
  const catalog = cat({ [DefaultTierName]: ['pi:host/default'], cheap: ['pi:host/cheap'] });
  const cfg = cfgOf({ models: {
    both: { [TaskKey]: ['pi:ws/task'], [DefaultKey]: ['pi:ws/default'] },
    default: { [DefaultKey]: ['pi:ws/default'] },
    other: { code: ['pi:ws/code'] },
    emptyd: { [DefaultKey]: [] },
  } });
  const cases: [string, Catalog, string[] | null, string][] = [
    ['both', catalog, ['pi:ws/task'], 'steps.both.task.models'],
    ['default', catalog, ['pi:ws/default'], 'steps.default.default.models'],
    ['other', catalog, ['pi:host/default'], 'step_tiers.default'],
    ['unlisted', catalog, ['pi:host/default'], 'step_tiers.default'],
    ['other', cat({ cheap: ['pi:host/cheap'] }), null, ''],
    ['other', null, null, ''],
  ];
  for (const [project, c, list, from] of cases) assert.deepStrictEqual(taskModels(cfg, project, c), { list, from }, project);
  assert.deepStrictEqual(taskModels(null, 'p', catalog), { list: ['pi:host/default'], from: 'step_tiers.default' }, 'no yaml');
  assert.deepStrictEqual(taskModels(cfg, 'emptyd', catalog), { list: [], from: 'steps.emptyd.default.models' }, 'present-empty default must govern the task lane');
});
test('workspace parameters parse', () => {
  const body = 'steps:\n' +
    '  p:\n' +
    '    fix:\n' +
    '      params: { image: "reg/img:1", aux: "" }\n' +
    '    code: { models: [pi:c], params: { image: x } }\n' +
    '    spec: { skip: true, params: { image: y } }\n';
  const cfg = loadWorkspaceYAML(writeYaml(body));
  assert.ok(cfg !== null);
  assert.deepStrictEqual(cfg.params, new Map([['p', map2({ fix: { image: 'reg/img:1', aux: '' }, code: { image: 'x' }, spec: { image: 'y' } })]]));
  assert.ok(!cfg.models?.get('p')?.has('fix'), 'a params-only entry declares no model chain');
  assert.deepStrictEqual(cfg.models?.get('p')?.get('code'), ['pi:c']);
  assert.equal(cfg.skip?.get('p')?.get('spec'), true);

  const at = 'a'.repeat(256);
  const atCfg = loadWorkspaceYAML(writeYaml('steps:\n  p:\n    fix: { params: { image: "' + at + '" } }\n'));
  assert.equal(atCfg?.params?.get('p')?.get('fix')?.get('image'), at, 'a 256-byte value loads');

  const long = 'a' + 'b'.repeat(64);
  for (const [name, [yaml, path, why]] of Object.entries({
    'name shape': ['steps:\n  p:\n    fix: { params: { Image: x } }\n', 'steps.p.fix.params.Image', '^[a-z][a-z0-9_]{0,63}$'],
    'name too long': ['steps:\n  p:\n    fix: { params: { ' + long + ': x } }\n', 'steps.p.fix.params.' + long, '^[a-z][a-z0-9_]{0,63}$'],
    newline: ['steps:\n  p:\n    fix: { params: { image: "a\\nb" } }\n', 'steps.p.fix.params.image', 'one line'],
    'carriage return': ['steps:\n  p:\n    fix: { params: { image: "a\\rb" } }\n', 'steps.p.fix.params.image', 'one line'],
    'over the bound': ['steps:\n  p:\n    fix: { params: { image: "' + at + 'b" } }\n', 'steps.p.fix.params.image', 'at most 256 bytes'],
    'not a string': ['steps:\n  p:\n    fix: { params: { image: 3 } }\n', 'steps.p.fix.params.image', 'string'],
    'not a mapping': ['steps:\n  p:\n    fix: { params: image }\n', 'steps.p.fix.params', 'mapping'],
    empty: ['steps:\n  p:\n    fix: { params: {} }\n', 'steps.p.fix.params', 'empty'],
    'on default': ['steps:\n  p:\n    default: { params: { image: x } }\n', 'steps.p.default.params', 'is no step'],
    'on task': ['steps:\n  p:\n    task: { params: { image: x } }\n', 'steps.p.task.params', 'is no step'],
  } as Obj<[string, string, string]>)) {
    const msg = loadErr(writeYaml(yaml));
    assert.ok(msg !== '' && msg.includes(path) && msg.includes(why), `${name}: refused naming ${path} and ${why}: ${msg}`);
  }
});
