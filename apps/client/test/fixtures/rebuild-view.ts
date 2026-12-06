// A 重建环境 list as GET /api/host/rebuild answers it (workstation/service/env-rebuild.ts), for rebuild.spec.ts,
// rebuild-client.test.ts and ui-type.spec.ts: one entry of each state, a setup with its commands, credentials and a snapshot.
export const rebuildList = (workspace: string) => ({
  workspace, plan: 'a'.repeat(64),
  repos: [{ name: 'app', declared: true, tools: true }],
  items: [
    { id: 'clone:docs', group: 'clone', label: '克隆 docs', state: 'missing', repos: ['docs'], detail: 'git@example.test:team/docs.git',
      command: 'git clone git@example.test:team/docs.git .repo/docs' },
    { id: 'package:jq', group: 'packages', label: 'jq', state: 'present', repos: ['app'], detail: '1.7.1-3', command: 'apt-get install jq' },
    { id: 'package:zstd', group: 'packages', label: 'zstd', state: 'missing', repos: ['app'], old: '1.5.5', command: 'apt-get install zstd' },
    { id: 'tool:node@24', group: 'tools', label: 'node 24', state: 'missing', repos: ['app'], old: '24.22.2', command: 'mise install node@24' },
    { id: 'setup:app/marker', group: 'setup', label: 'Compose 插件', state: 'check', repos: ['app'], detail: '执行时先跑检查命令，检查通过就跳过。',
      command: '# 检查\ndocker compose version\n# 执行\ncurl -fL https://example.test/compose -o ~/.docker/cli-plugins/docker-compose' },
    { id: 'image:redroid/redroid:15', group: 'images', label: 'redroid/redroid:15', state: 'different', repos: ['app'],
      detail: '已有 redroid/redroid:15，但不是声明的 sha256:1111111111111…，会重新拉取并改指这个标签。' },
    { id: 'image:old-host:1', group: 'images', label: 'old-host:1', state: 'manual', repos: ['app'],
      detail: '需从旧主机搬：这个镜像按 ID（333333333333）钉死，重新构建得不到同一个 ID。用 docker save / docker load 原样搬过来。' },
    { id: 'harness:pi', group: 'harnesses', label: 'Pi', state: 'present', repos: ['app'] },
    { id: 'plugin:helper@team', group: 'manual', label: 'Claude 插件 helper', state: 'manual', repos: ['app'],
      detail: '在 Claude Code 里用 /plugin 安装（插件市场 team）。' },
  ],
  credentials: [{ name: 'github-ssh', purpose: '克隆和推送', repos: ['app'] }],
  snapshot: { package: 'abcdef01', takenAt: '2026-12-06T08:00:00Z' },
});
