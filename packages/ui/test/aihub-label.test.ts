// carries: packages/ui/src/kit/aihub-label.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aihubName, builtinName, cellLabel, cellName, projectLabel } from '../src/kit/aihub-label.ts';

test('built-in AIHub uses short 内置 in labels and full 内置 AIHub in sentence helpers', () => {
  const cells = [
    { profile: 'default', builtin: true },
    { profile: 'team', builtin: false },
  ];
  assert.equal(builtinName, '内置');
  assert.equal(cellLabel(cells, 'default'), '内置');
  assert.equal(cellLabel(cells, 'team'), 'team');
  assert.equal(projectLabel(cells, 'default', 'notes'), '内置·notes');
  assert.equal(projectLabel(cells, 'team', 'web'), 'team.web');
  assert.equal(aihubName(cells, 'default'), '内置 AIHub');
  assert.equal(aihubName(cells, 'team'), 'AIHub team');
  assert.equal(cellName(cells[0]!), '内置 AIHub');
  assert.equal(cellName(cells[1]!), 'AIHub team');
});
