// The 「数据迁移」 page's copy and what it builds (shared/migration-copy.ts): the page never says 工作站, 客户端, 宿主机 or
// Cell (the release's bundle check refuses a page that does); three steps; the prompt names the published export skill's
// address and sha256 exactly as the host gave them and the contract; ② gives one full path for a Mac and one for Linux.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DROP_DIR, dropPaths, exportPrompt, LOCAL_CONTAINER, MIGRATION_COPY } from '../src/shared/migration-copy.ts';
import { importDirName } from '../../workstation/service/import-v02-upload.ts';

function texts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  // Each template is called with sample values of its parameters' kinds.
  if (typeof value === 'function') return [String(value('甲', 1, 2))];
  if (value && typeof value === 'object') return Object.values(value).flatMap(texts);
  return [];
}

const kit = { url: `https://polyforge.silgrid.ai/export-v02/${'ab'.repeat(32)}.tar`, sha256: 'ab'.repeat(32), size: 107_520 };

test('the migration copy never says 工作站, 客户端, 宿主机 or Cell', () => {
  const all = [...texts(MIGRATION_COPY), exportPrompt(kit, 'pf-v02-export/2')];
  assert.ok(all.length > 20, `only ${all.length} texts`);
  for (const text of all) assert.doesNotMatch(text, /工作站|客户端|宿主机|Cell/, text);
});

test('three steps: the prompt for the old environment, where the package goes, 「导入」; no transfer of its own', () => {
  assert.deepEqual(MIGRATION_COPY.steps, { export: '① 在旧环境里导出', drop: '② 把数据包拷到这台主机', import: '③ 导入' });
  assert.equal(MIGRATION_COPY.import.start, '导入');
  const all = texts(MIGRATION_COPY).join('\n');
  assert.doesNotMatch(all, /传输|SSH|临时钥匙|重新查找|下载导出工具/);
});

test('the prompt names the export skill\'s address, its sha256 and the contract, and where the skill goes', () => {
  const prompt = exportPrompt(kit, 'pf-v02-export/2');
  assert.ok(prompt.includes(`下载导出 skill：${kit.url}\n`), prompt);
  assert.ok(prompt.includes(`sha256 应为 ${kit.sha256}；不一致就停下`), prompt);
  assert.ok(prompt.includes('契约 pf-v02-export/2'), prompt);
  assert.ok(prompt.includes('~/.pi/agent/skills/') && prompt.includes('~/.claude/skills/'), prompt);
  assert.ok(prompt.includes('export-v02/SKILL.md') && prompt.includes('export-v02/export-v02.mjs'), prompt);
  assert.match(prompt, /完整路径/);
});

test('② one full path for the Mac app\'s own host and one for a Linux host, both the workspace\'s v02-import/', () => {
  assert.equal(DROP_DIR, importDirName);
  assert.deepEqual(dropPaths({ root: '/workspace', hostRoot: '/srv/polyforge/workspace', workspace: '/workspace/work' }), {
    mac: `~/Kiri/${LOCAL_CONTAINER}/workspace/work/v02-import/`,
    linux: '/srv/polyforge/workspace/work/v02-import/',
  });
  // Kiri's container of the Mac app's own host, whose workspace volume Finder shows under ~/Kiri/<container>/workspace.
  assert.ok(readFileSync(new URL('../../workstation/kiri/start.mjs', import.meta.url), 'utf8').includes(`const containerName = '${LOCAL_CONTAINER}';`));
  // No installer directory known (a host not installed by the Linux installer): named, not guessed.
  assert.equal(dropPaths({ root: '/workspace', hostRoot: null, workspace: '/workspace/a b' }).linux, '<工作空间目录>/a b/v02-import/');
  assert.equal(dropPaths({ root: '/', hostRoot: '/data/ws', workspace: '/proj' }).linux, '/data/ws/proj/v02-import/');
});
