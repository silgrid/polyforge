// The 「数据迁移」 panel's copy (shared/migration-copy.ts): the page never says 工作站, 客户端, 宿主机 or Cell (the release's
// bundle check refuses a page that does), and the sentences the design fixed (lanes/D29/MIGX-DESIGN/design.md §8) are
// the ones shown.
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

test('the migration copy never says 工作站, 客户端, 宿主机 or Cell, step ①\'s guide (the export kit\'s 使用说明) included', { timeout: 10_000 }, () => {
  const guide = texts(MIGRATION_COPY.guide);
  assert.ok(guide.some(text => text.includes('用 export-v02 skill 导出')), 'the guide is read');
  const all = texts(MIGRATION_COPY);
  assert.ok(all.length > 100, `only ${all.length} texts`);
  for (const text of all) assert.doesNotMatch(text, /工作站|客户端|宿主机|Cell/, text);
});

test('the design\'s fixed sentences (§8) are the panel\'s', () => {
  const copy = MIGRATION_COPY;
  assert.equal(copy.export.missing, '目标主机没有导出工具，请先升级它。');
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
  // v0.2.4: Pi Web's file browser uploads only into a session's working directory (dev.29 pi-web lib/file-access.ts), so the
  // kit goes into the workspace being exported, and is deleted there once unpacked (else it would be exported with it).
  const [v024, bare] = copy.guide.environments;
  assert.equal(v024.steps[0].text, '在旧环境的 Pi Web 文件浏览器里，把导出工具上传到要导出的那个工作空间。');
  assert.equal(v024.steps[1].code, '工作空间里有 {file}，sha256 应为 {sha256}。请核对，一致就解压到 /root/.pi/agent/skills/'
    + '（应得到 export-v02/SKILL.md 和 export-v02.mjs），解压后把工作空间里的这个压缩包删掉，不一致就停下告诉我。');
  assert.doesNotMatch(JSON.stringify(v024), /上传到 \/root|家目录下有/);
  assert.equal(bare.steps[0].code, 'scp {file} 用户@机器:~/');
});
