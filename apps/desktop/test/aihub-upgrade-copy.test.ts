// The page never says 工作站, 客户端, 宿主机 or Cell: the release's bundle check refuses a page that does.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIHUB_UPGRADE_COPY } from '../src/shared/aihub-upgrade-copy.ts';

function texts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'function') return [String(value('drill', '0.3.0-rc.1')), String(value('甲'))];
  if (value && typeof value === 'object') return Object.values(value).flatMap(texts);
  return [];
}

test('the AIHub upgrade copy never says 工作站, 客户端, 宿主机 or Cell', { timeout: 10_000 }, () => {
  const all = texts(AIHUB_UPGRADE_COPY);
  assert.ok(all.length > 60, `only ${all.length} texts`);
  for (const text of all) assert.doesNotMatch(text, /工作站|客户端|宿主机|Cell/, text);
});
