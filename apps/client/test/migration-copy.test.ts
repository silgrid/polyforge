// The 「数据迁移」 panel's copy (shared/migration-copy.ts): the page never says 工作站, 客户端, 宿主机 or Cell (the release's
// bundle check refuses a page that does), and the sentences the design fixed (lanes/D29/MIGX-DESIGN/design.md §8) are
// the ones shown. The export kit's 使用说明 (migrate-v02/export-guide.json) is the service's (test/import-v02-upload.test.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import { MIGRATION_COPY } from '../src/shared/migration-copy.ts';

function texts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  // Each template is called with sample values of its parameters' kinds.
  if (typeof value === 'function') return [String(value('甲', 1, 2))];
  if (value && typeof value === 'object') return Object.values(value).flatMap(texts);
  return [];
}

test('the migration copy never says 工作站, 客户端, 宿主机 or Cell', { timeout: 10_000 }, () => {
  const all = texts(MIGRATION_COPY);
  assert.ok(all.length > 100, `only ${all.length} texts`);
  for (const text of all) assert.doesNotMatch(text, /工作站|客户端|宿主机|Cell/, text);
});

test('no export step of its own (polyforge#319): 迁到, then three numbered steps; the export tool goes in from ①, the download a fallback', { timeout: 10_000 }, () => {
  const copy = MIGRATION_COPY;
  assert.deepEqual(copy.steps, { target: '迁到', source: '① 数据从哪里来', transfer: '② 传输', import: '③ 导入' });
  assert.equal('export' in copy, false);
  assert.equal('guide' in copy, false);
  assert.equal(copy.kit.manual, '下载导出工具，手动装');
  assert.equal(copy.kit.missing, '目标主机没有导出工具，请先升级它。');
  assert.match(copy.kit.nextContainer, /要导出的那个工作空间新建一个会话/);
  assert.match(copy.kit.nextMachine, /进入要导出的工作空间目录开一个会话（pf 的 daemon 要在跑）/);
  // This Mac's own files are a typed path only: its next step is that path, not 「重新查找」.
  assert.match(copy.kit.nextMac, /进入要导出的工作空间目录开一个会话（pf 的 daemon 要在跑）.*「数据包路径」/);
  assert.doesNotMatch(copy.kit.nextMac, /重新查找/);
  assert.match(copy.kit.v03('甲'), /不用装导出工具.*「⋯ → 导出」/);
  assert.match(copy.kit.keep, /数据包只保留 3 天/);
  assert.equal(copy.target.missingDir('work', '/srv/w'),
    "工作空间 work 的目录 /srv/w 不在了。请在这台主机的终端执行 mkdir -p '/srv/w' 重新建好它，或在「设置 → 工作空间」移除这个工作空间后重新添加。");
});

test('the design\'s fixed sentences (§8) are the panel\'s', () => {
  const copy = MIGRATION_COPY;
  assert.equal(copy.target.noSpace('2.4 GB', '1.1 GB'), '磁盘空间不足：传输并导入这个包约需 2.4 GB，这个工作空间只剩 1.1 GB。');
  assert.equal(copy.source.firstConnect('10.0.0.5', 'SHA256:abc'), '第一次连接 10.0.0.5，它的指纹是 SHA256:abc。确认是这台机器再继续。');
  assert.equal(copy.source.passwordWrong, '密码不对，或这台机器不允许密码登录。可以改用「执行一行命令」。');
  assert.equal(copy.source.unreachable('10.0.0.5', 22), '目标主机连不上 10.0.0.5:22。请确认它能访问那台机器。');
  assert.equal(copy.source.dockerDenied,
    '这个账号不能使用 docker。请改用 root 登录，或把账号加入 docker 组；数据包如果就在机器的目录里，也可以选「机器本身的目录」。');
  assert.equal(copy.source.containerStopped, '这个容器没有运行，列不出数据包。可以先在旧环境启动它，或直接输入数据包路径。');
  assert.equal(copy.source.notFound, '没有找到数据包。请确认已在旧环境完成导出，或输入导出时给出的路径。');
  assert.equal(copy.source.notPackage, '这个文件不是导出的数据包（读不到 manifest.json）。');
  assert.equal(copy.source.macLocalRemote, '本机的旧容器只能迁到本机主机。');
  assert.equal(copy.transfer.sameHost, '同一台机器：直接在机器上复制（中断需从头再来）。');
  assert.equal(copy.transfer.fallback('命名卷'), '目标工作空间不在机器的普通目录里（命名卷），改用网络传输，可断点续传。');
  assert.equal(copy.transfer.reconnecting(4, '805 MB', 2), '连接中断，4 秒后从 805 MB 处接着传（第 2 次重试）。');
  assert.equal(copy.transfer.sameHostRestart, '复制中断，已清掉半截文件，正在从头重来。');
  assert.equal(copy.transfer.needsAuth, '那台机器拒绝了临时钥匙（可能已过期或被删除），请重新登录。');
  assert.equal(copy.transfer.sourceChanged, '数据包在传输中被改动，已从头重新传。');
  assert.equal(copy.transfer.shaMismatch, '传完的文件与原包不一致，已删除。请重新传输。');
  assert.equal(copy.transfer.canceled, '已取消，传了一半的文件和那台机器上的临时钥匙已删除。');
  assert.equal(copy.transfer.keyLeft, '那台机器上的临时钥匙还没删掉（连不上），24 小时后会自动失效。');
  assert.equal(copy.transfer.waitingPump, '等待 Mac 应用继续搬运（重新打开应用后会自动继续）。');
  assert.equal(copy.import.noHarness, '主机上没有可用的 Harness（Pi 或 Claude Code），未能新建对话。');
});
