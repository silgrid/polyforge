// The words of a shared AIHub's 「版本与升级」 and 「升级…」 (shared/aihub-upgrade-copy.ts, polyforge#302): the page never
// says 工作站, 客户端, 宿主机 or Cell (the release's bundle check refuses a page that does); every phase has its words.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIHUB_UPGRADE_COPY } from '../src/shared/aihub-upgrade-copy.ts';

function texts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  // Each template is called with sample values of its parameters' kinds.
  if (typeof value === 'function') return [String(value('drill', '0.3.0-beta.1')), String(value('甲'))];
  if (value && typeof value === 'object') return Object.values(value).flatMap(texts);
  return [];
}

test('the AIHub upgrade copy never says 工作站, 客户端, 宿主机 or Cell', { timeout: 10_000 }, () => {
  const all = texts(AIHUB_UPGRADE_COPY);
  assert.ok(all.length > 60, `only ${all.length} texts`);
  for (const text of all) assert.doesNotMatch(text, /工作站|客户端|宿主机|Cell/, text);
});

test('the dialog says each phase, the outcome with the version before, and asks for the version typed', { timeout: 10_000 }, () => {
  const { dialog } = AIHUB_UPGRADE_COPY;
  assert.deepEqual(Object.keys(dialog.phase), ['connect', 'download', 'check', 'backup', 'switch', 'verify']);
  assert.equal(dialog.upgraded('0.3.0-beta.1', 'v0.3.0-dev.31'), '已从 v0.3.0-dev.31 升级到 0.3.0-beta.1。');
  assert.equal(dialog.confirm('0.3.0-beta.1'), '输入 0.3.0-beta.1 确认升级');
  assert.equal(AIHUB_UPGRADE_COPY.row.found('upgrade', '0.3.0-beta.1'), '服务器上有一次升级（0.3.0-beta.1）正在进行。');
});
