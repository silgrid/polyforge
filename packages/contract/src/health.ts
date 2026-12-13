export type HealthCheck = {
  name: string;
  scope: 'cell' | 'host';
  need: 0 | 1 | 2;
  title: string;
  group: 'host' | 'workspace';
  fix?: Partial<Record<'warn' | 'fail', string>>;
  action?: 'connections' | 'workspaces' | 'identity';
};

// Scope controls repetition per connection; group is the object the page helps repair.
export const healthChecks = {
  doctor: [
    { name: 'config', scope: 'cell', need: 0, title: '主机配置文件', group: 'host', fix: { fail: '配置文件读不出来，依赖它的检查都跳过了，见原文。' } },
    { name: 'workspace mapping', scope: 'cell', need: 0, title: '工作空间映射', group: 'workspace',
      fix: { warn: '有连接还没有映射工作空间：它只读数据，不执行工单。', fail: '工作空间映射有误，见原文。' }, action: 'workspaces' },
    { name: 'workspace dirs', scope: 'cell', need: 1, title: '工作空间目录', group: 'workspace', fix: { fail: '有映射的工作空间目录不存在。' } },
    { name: 'workspace layout', scope: 'cell', need: 1, title: '工作空间布局', group: 'workspace', fix: { warn: '工作空间根目录里有不该放的东西，去处见原文。' } },
    { name: 'workspace scratch', scope: 'cell', need: 1, title: '临时目录', group: 'host', fix: { warn: '临时目录里有过期或放错位置的内容。' } },
    { name: 'capsule retention', scope: 'cell', need: 0, title: '胶囊保留', group: 'workspace', fix: { warn: '有可以精简的旧胶囊。' } },
    { name: 'rebuildable artifacts', scope: 'cell', need: 0, title: '可重建产物', group: 'workspace', fix: { warn: '已结束的工单里有可以删掉的构建产物。' } },
    { name: 'disk watermark', scope: 'cell', need: 1, title: '磁盘用量', group: 'host', fix: { warn: '磁盘用量超过 70%，或有目录读不出来，见原文。' } },
    { name: 'workspace repo clones', scope: 'cell', need: 1, title: '仓库克隆', group: 'workspace', fix: { warn: '有仓库克隆里有未提交或未推送的改动，见原文。' } },
    { name: 'light verification fallbacks', scope: 'cell', need: 1, title: '轻量验证回退', group: 'workspace' },
    { name: 'workspace memory policy', scope: 'cell', need: 1, title: '记忆策略', group: 'workspace',
      fix: { warn: '有工作空间还没有记忆策略：在终端运行 pf init <工作空间> 写入默认策略。' } },
    { name: 'pf build', scope: 'host', need: 0, title: 'Polyforge 版本', group: 'host' },
    { name: 'python3', scope: 'host', need: 0, title: 'Python 3（步骤脚本用）', group: 'host', fix: { fail: '步骤脚本要 Python 3.12 或更新版本，修法见原文。' } },
    { name: 'null device', scope: 'host', need: 0, title: '/dev/null', group: 'host', fix: { fail: '/dev/null 不再是空设备，请在系统中检查设备，见原文。' } },
    { name: 'audit tools', scope: 'host', need: 0, title: '依赖审计工具', group: 'host', fix: { warn: '缺少依赖审计用的 npm 或 govulncheck，完整门禁的依赖审计会失败。' } },
    { name: 'host prerequisites', scope: 'cell', need: 1, title: '项目要求的主机工具', group: 'workspace',
      fix: { fail: '有项目要求的工具在此主机上没装好，各项目给的安装提示见原文。', warn: '有项目的主机要求读不出来，见原文。' } },
    { name: 'environment declarations', scope: 'cell', need: 1, title: '环境声明', group: 'workspace',
      fix: { warn: '有仓库的环境声明里写了地址，见原文。', fail: '有仓库的环境声明不合格，不会部署它，逐个原因见原文。' } },
    { name: 'git identity', scope: 'host', need: 0, title: 'Git 身份', group: 'host', fix: { warn: '提交用的 Git 身份没有配好。' }, action: 'identity' },
    { name: 'server reach', scope: 'cell', need: 0, title: '连得上 AIHub', group: 'host', fix: { fail: '连不上 AIHub，见原文。' }, action: 'connections' },
    { name: 'daemon socket', scope: 'host', need: 0, title: '执行引擎', group: 'host', fix: { fail: '执行引擎没有回答，请检查主机服务。' } },
    { name: 'config reload', scope: 'cell', need: 0, title: '配置热加载', group: 'host', fix: { warn: '配置文件的改动没有生效，见原文。' } },
    { name: 'daemon command path', scope: 'cell', need: 0, title: '步骤的 PATH', group: 'host', fix: { warn: '步骤的 PATH 上找不到某些工具，修法（pf config 命令）见原文。' } },
    { name: 'workspace yaml', scope: 'cell', need: 1, title: '工作空间配置', group: 'workspace', fix: { warn: '工作空间配置（.polyforge.yaml）有需要注意的地方，见原文。',
      fail: '工作空间配置（.polyforge.yaml）有错，领取工单会被拒绝，见原文。' } },
    { name: 'workflow lanes', scope: 'cell', need: 1, title: '工作流', group: 'workspace', fix: { warn: '有工作流定义需要注意，见原文。', fail: '有内置工作流定义有错，见原文。' } },
    { name: 'lanes available', scope: 'cell', need: 1, title: '可用的工作流', group: 'workspace',
      fix: { warn: '有项目还没有可用的工作流：在「工作流」页新建一条，或在工作空间的 .polyforge/workflows/ 里加一条。' } },
    { name: 'aihub projects', scope: 'cell', need: 2, title: '映射的项目', group: 'workspace', fix: { fail: '有映射的项目在 AIHub 上读不到。' }, action: 'workspaces' },
    { name: 'auth', scope: 'cell', need: 2, title: 'AIHub 密钥', group: 'host', fix: { fail: 'AIHub 不接受这个连接的密钥。' }, action: 'connections' },
  ] satisfies HealthCheck[],
  hostop: ['pageReady', 'authReady', 'socketReady', 'hubReady'],
} as const;
