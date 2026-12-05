// The host's answers of GET/POST /api/sessions/<id>/permissions (apps/workstation/service permissions.ts), as the
// browser tests stub them: each point worded for its harness, the five presets, and which this host can start.
import type { PermissionChoice, PermissionPreset, SessionPermissions } from '../src/shared/contract.ts';

type Id = 'allow-all' | 'ask' | 'guard' | 'workspace' | 'read-only' | 'custom';
const none: string[] = [];
export const points = {
  'allow-all': { autonomy: 'full', files: 'any', network: 'open', confirm: none, deny: none, enforce: 'soft' },
  ask: { autonomy: 'ask', files: 'any', network: 'open', confirm: none, deny: none, enforce: 'soft' },
  guard: { autonomy: 'full', files: 'workspace', network: 'open', confirm: ['push', 'destructive'], deny: none, enforce: 'soft' },
  workspace: { autonomy: 'full', files: 'workspace', network: 'off', confirm: none, deny: none, enforce: 'hard' },
  'read-only': { autonomy: 'full', files: 'read-only', network: 'off', confirm: none, deny: none, enforce: 'hard' },
  // dev.30's Pi 按需确认, migrated: the isolated workspace asking each write
  custom: { autonomy: 'ask', files: 'workspace', network: 'off', confirm: none, deny: none, enforce: 'hard' },
} as const;
const labels: Record<Id, string> = { 'allow-all': '全部放行', ask: '按需确认', guard: '防误操作', workspace: '项目内隔离', 'read-only': '只读隔离', custom: '自定义' };
const guard = '只在项目内改文件，直接运行命令；push、删除类命令先问你；只管文件工具和直接写出的命令，经脚本间接执行的拦不住。';
export const descriptions: Record<'pi' | 'claude', Record<Id, string>> = {
  pi: {
    'allow-all': '直接改文件、运行命令。', ask: '改文件、运行命令前先问你。', guard,
    workspace: '只能访问项目文件，可直接修改；不能运行命令或联网。', 'read-only': '只能读取项目文件；不能修改、运行命令或联网。',
    custom: '只能访问项目文件，修改前先问你；不能运行命令或联网。',
  },
  claude: {
    'allow-all': '直接改文件、运行命令和联网。', ask: '改文件、运行命令或联网前先问你（按 Claude 原生规则）。', guard,
    workspace: '只能访问项目文件，每次读写前先问你；不能运行命令或联网。', 'read-only': '只能读取项目文件，每次读取前先问你；不能修改、运行命令或联网。',
    custom: '只能访问项目文件，每次读写前先问你；不能运行命令或联网。',
  },
};

export function choice(id: Id, harness: 'pi' | 'claude' = 'pi'): PermissionChoice {
  const tag = id === 'allow-all' ? undefined : points[id].enforce === 'hard' ? '隔离' : '软约束';
  return { id, label: labels[id], ...(tag ? { tag } : {}), description: descriptions[harness][id], access: points[id] };
}

/** A host's answer: `unavailable` maps the presets it cannot start to their reasons. */
export function permissionView({ harness = 'pi', requested = 'allow-all', active, unavailable = {}, reason }: {
  harness?: 'pi' | 'claude'; requested?: Id; active?: Id | null; unavailable?: Partial<Record<Id, string>>; reason?: string;
} = {}): SessionPermissions {
  const presets: PermissionPreset[] = (['allow-all', 'ask', 'guard', 'workspace', 'read-only'] as const).map(id => ({
    ...choice(id, harness), available: !unavailable[id], ...(unavailable[id] ? { reason: unavailable[id] } : {}),
    strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' },
  }));
  return { requested: choice(requested, harness), active: active ? choice(active, harness) : null, presets, ...(reason ? { reason } : {}) };
}

/** The id of the point a POST body names, by the stubbed points. */
export function postedId(body: { access?: unknown }): Id | undefined {
  if (body.access === null) return 'allow-all';
  return (Object.keys(points) as Id[]).find(id => JSON.stringify(points[id]) === JSON.stringify(body.access));
}

/** A harness's new-session point as /api/settings/session-defaults rows carry it (session-defaults.ts project). */
export function defaultPermission(harness: 'pi' | 'claude', requested: Id = 'allow-all', unavailable: Partial<Record<Id, string>> = {}) {
  const { requested: point, presets } = permissionView({ harness, requested, unavailable });
  return { requested: point, presets, description: '仅作为新会话的请求，以运行时实际生效为准。' };
}
