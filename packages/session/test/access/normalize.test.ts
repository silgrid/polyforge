import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AccessError, allowAll, normalize, normalizeAction, presetIds, presetOf, presets, sameAccess, strictest,
  type Access, type AccessErrorCode, type PresetId,
} from '../../src/access/index.ts';

const T = { timeout: 10_000 };

test('the presets are auth-model §1.2 table, the same on every harness', T, () => {
  const want: Record<PresetId, Access> = {
    'allow-all': { autonomy: 'full', files: 'any', network: 'open', confirm: [], deny: [] },
    ask: { autonomy: 'ask', files: 'any', network: 'open', confirm: [], deny: [] },
    guard: { autonomy: 'full', files: 'workspace', network: 'open', confirm: ['push', 'destructive'], deny: [] },
    look: { autonomy: 'full', files: 'read-only', network: 'open', confirm: [], deny: [] },
  };
  assert.deepEqual(presetIds, ['allow-all', 'ask', 'guard', 'look']);
  assert.deepEqual(presets, want);
  assert.equal(presets['allow-all'], allowAll);
  for (const id of presetIds) assert.ok(Object.isFrozen(presets[id]), id);
});

test('normalize fills the allow-all defaults and canonicalizes the lists', T, () => {
  const cases: [string, unknown, Access][] = [
    ['empty object', {}, allowAll],
    ['one key', { files: 'workspace' }, { ...allowAll, files: 'workspace' }],
    ['whole point', { autonomy: 'edits', files: 'read-only', network: 'off', confirm: ['install'], deny: ['push'] },
      { autonomy: 'edits', files: 'read-only', network: 'off', confirm: ['install'], deny: ['push'] }],
    ['duplicates go, classes in order then cmd: sorted',
      { deny: ['cmd:z *', 'install', 'push', 'cmd:a *', 'push', 'cmd:z *'] },
      { ...allowAll, deny: ['push', 'install', 'cmd:a *', 'cmd:z *'] }],
    ['a cmd: glob is trimmed, its blank runs folded', { confirm: ['cmd:  docker \t push   * '] },
      { ...allowAll, confirm: ['cmd:docker push *'] }],
  ];
  for (const [name, input, want] of cases) assert.deepEqual(normalize(input), want, name);
});

test('normalize refuses what does not read, naming the key', T, () => {
  const cases: [string, unknown, AccessErrorCode, string][] = [
    ['not an object', 'allow-all', 'not-object', ''],
    ['an array', [], 'not-object', ''],
    ['null', null, 'not-object', ''],
    ['unknown key', { profile: 'confirm' }, 'unknown-key', 'profile'],
    ['autonomy outside its set', { autonomy: 'auto' }, 'bad-value', 'autonomy'],
    ['files outside its set', { files: 'repo' }, 'bad-value', 'files'],
    ['network outside its set', { network: 'on' }, 'bad-value', 'network'],
    ['a key the point no longer has', { enforce: 'soft' }, 'unknown-key', 'enforce'],
    ['a list that is not one', { deny: 'push' }, 'bad-value', 'deny'],
    ['an unknown class', { deny: ['push', 'delete'] }, 'bad-value', 'deny[1]'],
    ['an empty cmd: glob', { confirm: ['cmd:   '] }, 'bad-value', 'confirm[0]'],
    ['a newline in a cmd: glob', { deny: ['cmd:git push\nrm -rf /'] }, 'bad-value', 'deny[0]'],
    ['a non-string action', { deny: [1] }, 'bad-value', 'deny[0]'],
  ];
  for (const [name, input, code, key] of cases) {
    assert.throws(() => normalize(input), (e: unknown) => e instanceof AccessError && e.code === code && e.key === key, name);
  }
});

test('normalizeAction: a class as is, cmd: canonical', T, () => {
  assert.equal(normalizeAction('destructive'), 'destructive');
  assert.equal(normalizeAction('cmd:make  deploy'), 'cmd:make deploy');
  assert.throws(() => normalizeAction('cmd:'), AccessError);
  assert.throws(() => normalizeAction('Push'), AccessError);
});

test('presetOf names a preset point and answers custom for any other', T, () => {
  for (const id of presetIds) assert.equal(presetOf(presets[id]), id);
  const cases: [Access, PresetId | 'custom'][] = [
    [normalize({ autonomy: 'full', files: 'workspace', confirm: ['destructive', 'push'] }), 'guard'],
    [normalize({ files: 'workspace', confirm: ['push'] }), 'custom'],
    [normalize({ autonomy: 'ask', files: 'workspace', network: 'off' }), 'custom'],
    [normalize({ autonomy: 'edits' }), 'custom'],
    [normalize({ deny: ['install'] }), 'custom'],
    [normalize({}), 'allow-all'],
  ];
  for (const [access, want] of cases) assert.equal(presetOf(access), want, JSON.stringify(access));
  assert.ok(sameAccess(normalize({ confirm: ['cmd:b', 'cmd:a'] }), { ...allowAll, confirm: ['cmd:a', 'cmd:b'] }));
});

test('strictest takes the tighter of two permissions in every item, whichever comes first', T, () => {
  const { 'allow-all': all, ask, guard, look } = presets;
  for (const point of [all, ask, guard, look]) assert.deepEqual([strictest(all, point), strictest(point, all), strictest(point, point)], [point, point, point]);
  assert.deepEqual(strictest(ask, look), { autonomy: 'ask', files: 'read-only', network: 'open', confirm: [], deny: [] });
  assert.deepEqual(strictest(guard, look), { ...look, confirm: guard.confirm });
  assert.deepEqual(strictest(ask, guard), { ...guard, autonomy: 'ask' });
  const custom = normalize({ autonomy: 'edits', network: 'off', confirm: ['install'], deny: ['push', 'cmd:rm *'] });
  assert.deepEqual(strictest(custom, guard), normalize({ autonomy: 'edits', files: 'workspace', network: 'off', confirm: ['install', ...guard.confirm], deny: ['push', 'cmd:rm *'] }));
  for (const a of [all, ask, guard, look, custom]) for (const b of [all, ask, guard, look, custom]) assert.deepEqual(strictest(a, b), strictest(b, a));
});
