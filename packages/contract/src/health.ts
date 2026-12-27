export type HealthCheck = {
  name: string;
  scope: 'cell' | 'host';
  need: 0 | 1 | 2;
  /** Absent: only the command line runs the check. The page makes the checks of one title on one connection one row. */
  title?: string;
  group?: 'host' | 'workspace';
  fix?: Partial<Record<'warn' | 'fail', string>>;
  action?: 'connections' | 'workspaces' | 'identity';
};

// Scope controls repetition per connection; group is the object the page helps repair.
export const healthChecks = {
  doctor: [
    { name: 'config', scope: 'cell', need: 0, title: '主机配置文件', group: 'host', fix: { fail: '配置文件读不出来，依赖它的检查都跳过了，见原文。' } },
    { name: 'workspace mapping', scope: 'cell', need: 0, title: '工作空间目录', group: 'workspace',
      fix: { warn: '有连接还没有映射工作空间：它只读数据，不执行工单。', fail: '工作空间映射有误，见原文。' }, action: 'workspaces' },
    { name: 'workspace dirs', scope: 'cell', need: 1, title: '工作空间目录', group: 'workspace', fix: { fail: '有映射的工作空间目录不存在。' }, action: 'workspaces' },
    { name: 'workspace layout', scope: 'cell', need: 1 },
    { name: 'workspace scratch', scope: 'cell', need: 1, title: '临时目录', group: 'host', fix: { warn: '临时目录里有放错位置或清不掉的内容，见原文。' } },
    { name: 'capsule retention', scope: 'cell', need: 0 },
    { name: 'rebuildable artifacts', scope: 'cell', need: 0 },
    { name: 'disk watermark', scope: 'cell', need: 1 },
    { name: 'workspace repo clones', scope: 'cell', need: 1 },
    { name: 'light verification fallbacks', scope: 'cell', need: 1 },
    { name: 'pf build', scope: 'host', need: 0, title: 'Polyforge 版本', group: 'host' },
    { name: 'null device', scope: 'host', need: 0 },
    { name: 'audit tools', scope: 'host', need: 0 },
    { name: 'host prerequisites', scope: 'cell', need: 1, title: '项目要求的主机工具', group: 'workspace',
      fix: { fail: '有项目要求的工具在此主机上没装好，各项目给的安装提示见原文。', warn: '有项目的主机要求读不出来，见原文。' } },
    { name: 'environment declarations', scope: 'cell', need: 1 },
    { name: 'repository checks', scope: 'cell', need: 1, title: '项目的检查', group: 'workspace' },
    { name: 'git identity', scope: 'host', need: 0, title: 'Git 身份', group: 'host', fix: { warn: '提交用的 Git 身份没有配好。' }, action: 'identity' },
    { name: 'server reach', scope: 'cell', need: 0, title: '连得上 AIHub', group: 'host', fix: { fail: '连不上 AIHub，见原文。' }, action: 'connections' },
    { name: 'daemon socket', scope: 'host', need: 0, title: '服务', group: 'host', fix: { fail: '执行引擎没有回答，请检查主机服务。' } },
    { name: 'config reload', scope: 'cell', need: 0 },
    { name: 'daemon command path', scope: 'cell', need: 0, title: '步骤的 PATH', group: 'host', fix: { warn: '步骤的 PATH 上找不到某些工具，请检查 config.toml 中的 host.command_path，见原文。' } },
    { name: 'workspace yaml', scope: 'cell', need: 1, title: '工作空间配置', group: 'workspace', fix: { warn: '请检查「设置 › AIHub › 项目」里的模型和步骤设置，见原文。',
      fail: '项目设置文件有错，或读不出工作流，见原文。' } },
    { name: 'workflow lanes', scope: 'cell', need: 1, title: '工作流', group: 'workspace', fix: { warn: '有工作流定义需要注意，见原文。', fail: '有内置工作流定义有错，见原文。' } },
    { name: 'lanes available', scope: 'cell', need: 1, title: '工作流', group: 'workspace',
      fix: { warn: '这台主机没有可用的工作流：在「工作流」页新建一条。' } },
    { name: 'aihub projects', scope: 'cell', need: 2, title: '工作空间目录', group: 'workspace', fix: { fail: '有映射的项目在 AIHub 上读不到。' }, action: 'workspaces' },
    { name: 'auth', scope: 'cell', need: 2, title: '连得上 AIHub', group: 'host', fix: { fail: 'AIHub 不接受这个连接的密钥。' }, action: 'connections' },
  ] satisfies HealthCheck[],
  hostop: ['pageReady', 'authReady', 'socketReady', 'hubReady'],
} as const;
