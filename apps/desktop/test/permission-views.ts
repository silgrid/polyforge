// The host's answers of GET/POST /api/sessions/<id>/permissions (apps/station permissions.ts), as the
// browser tests stub them: each point worded for its harness, the presets, and which this host can start.
import type { PermissionChoice, PermissionPreset, SessionPermissions } from '@polyforge/contract';

type Id = 'allow-all' | 'ask' | 'guard' | 'custom';
const none: string[] = [];
export const points = {
  'allow-all': { autonomy: 'full', files: 'any', network: 'open', confirm: none, deny: none },
  ask: { autonomy: 'ask', files: 'any', network: 'open', confirm: none, deny: none },
  guard: { autonomy: 'full', files: 'workspace', network: 'open', confirm: ['push', 'destructive'], deny: none },
  custom: { autonomy: 'ask', files: 'workspace', network: 'off', confirm: none, deny: none },
} as const;
const labels: Record<Id, string> = { 'allow-all': '全部放行', ask: '按需确认', guard: '防误操作', custom: '自定义' };
const guard = '只在项目内改文件，直接运行命令；push、删除类命令先问你；只管文件工具和直接写出的命令，经脚本间接执行的拦不住。';
const custom = '只在项目内改文件，改文件、运行命令前先问你；不能用联网工具；只管文件工具和直接写出的命令，经脚本间接执行的拦不住。';
export const descriptions: Record<'pi' | 'claude' | 'antigravity', Record<Id, string>> = {
  pi: { 'allow-all': '直接改文件、运行命令。', ask: '改文件、运行命令前先问你。', guard, custom },
  claude: { 'allow-all': '直接改文件、运行命令和联网。', ask: '改文件、运行命令或联网前先问你（按 Claude 原生规则）。', guard, custom },
  antigravity: { 'allow-all': '直接改文件、运行命令和联网。', ask: '改文件、运行命令或联网前先问你。', guard, custom },
};

export function choice(id: Id, harness: 'pi' | 'claude' | 'antigravity' = 'pi'): PermissionChoice {
  return { id, label: labels[id], ...(id === 'allow-all' ? {} : { tag: '软约束' }), description: descriptions[harness][id], access: points[id] };
}

/** A host's answer: `unavailable` maps the presets it cannot start to their reasons. */
export function permissionView({ harness = 'pi', requested = 'allow-all', active, unavailable = {}, reason }: {
  harness?: 'pi' | 'claude' | 'antigravity'; requested?: Id; active?: Id | null; unavailable?: Partial<Record<Id, string>>; reason?: string;
} = {}): SessionPermissions {
  const presets: PermissionPreset[] = (['allow-all', 'ask', 'guard'] as const).map(id => ({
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
export function defaultPermission(harness: 'pi' | 'claude' | 'antigravity', requested: Id = 'allow-all', unavailable: Partial<Record<Id, string>> = {}) {
  const { requested: point, presets } = permissionView({ harness, requested, unavailable });
  return { requested: point, presets, description: '仅作为新会话的请求，以运行时实际生效为准。' };
}
