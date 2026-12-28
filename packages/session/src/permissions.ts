import { allowAll, enforcement, normalize, presetIds, presetOf, presets, sameAccess } from './access/index.ts';
import type { Access, AccessHarness, AccessStrengths, Action, PresetId } from './access/index.ts';
import type { AccessCapability } from './adapters/types.ts';
import { failure } from '@polyforge/kernel';

// The host words each point for its harness: the client keeps no text of its own.

export type PermissionChoice = { id: PresetId | 'custom'; label: string; tag?: '软约束'; description: string; access: Access };
/** `available`: this host can start it; `reason`: why not. */
export type PermissionPreset = PermissionChoice & { available: boolean; reason?: string; strengths: AccessStrengths };

const labels: Readonly<Record<PresetId | 'custom', string>> = { 'allow-all': '全部放行', ask: '按需确认', guard: '防误操作', custom: '自定义' };
const actionNames: Readonly<Record<string, string>> = { push: 'push', destructive: '删除类命令', install: '装包命令' };
const actions = (list: readonly Action[]) => list.map(action => actionNames[action] ?? `「${action.slice('cmd:'.length)}」`).join('、');
const noCapability = '运行时未报告可选的权限。';

function describe(harness: AccessHarness, access: Access): string {
  const { autonomy, files, network, confirm, deny } = access;
  const web = harness === 'claude' && network === 'open';
  const parts = [
    autonomy === 'ask' && files === 'any' ? web ? '改文件、运行命令或联网前先问你（按 Claude 原生规则）' : '改文件、运行命令前先问你'
      : autonomy === 'full' && files === 'any' ? web ? '直接改文件、运行命令和联网' : '直接改文件、运行命令'
      : `${files === 'read-only' ? '不改文件' : files === 'workspace' ? '只在项目内改文件' : '直接改文件'}，` +
        `${autonomy === 'full' ? '直接运行命令' : autonomy === 'edits' ? '运行命令前先问你' : '改文件、运行命令前先问你'}`,
    ...(network === 'off' ? ['不能用联网工具'] : []),
    ...(confirm.length ? [`${actions(confirm)}先问你`] : []),
    ...(deny.length ? [`${actions(deny)}一律拒绝`] : []),
  ];
  // A soft limit binds the file and web tools and the commands as written; a script that runs one is not seen.
  if (files !== 'any' || network === 'off' || confirm.length || deny.length) parts.push('只管文件工具和直接写出的命令，经脚本间接执行的拦不住');
  return `${parts.join('；')}。`;
}

export function permissionChoice(harness: AccessHarness, access: Access): PermissionChoice {
  const id = presetOf(access);
  return { id, label: labels[id], ...(id === 'allow-all' ? {} : { tag: '软约束' as const }), description: describe(harness, access), access };
}

/** undefined when `access` can start here; without a `capability` only 全部放行 can. */
export function permissionRefusal(access: Access, capability: AccessCapability | undefined): string | undefined {
  if (sameAccess(access, allowAll)) return;
  return capability ? capability.refusal(access) : noCapability;
}

export function permissionPresets(harness: AccessHarness, capability: AccessCapability | undefined): PermissionPreset[] {
  return presetIds.map(id => {
    const reason = permissionRefusal(presets[id], capability);
    return { ...permissionChoice(harness, presets[id]), available: !reason, ...(reason ? { reason } : {}),
      strengths: enforcement(harness, presets[id]).strengths };
  });
}

/**
 * null reads as 全部放行; what does not read is a 400. Only the host login cookie reaches the routes that take a point,
 * and a step agent holds no cookie.
 */
export function postedAccess(input: Record<string, unknown>, keys: readonly string[]): Access {
  if (Object.keys(input).length !== keys.length || !keys.every(key => Object.hasOwn(input, key))) {
    throw failure(400, 'Expected an authorization point or null.', { accepted: false });
  }
  if (input.access === null) return allowAll;
  try { return normalize(input.access); }
  catch (error) { throw failure(400, `Expected an authorization point or null: ${(error as Error).message}.`, { accepted: false }); }
}

/**
 * A point as meta.json or the defaults file keeps it: undefined when absent. One that does not read — a key or value
 * this version does not know, a newer version's or a removed one's — reads as 按需确认, so the session stays and asks
 * before each change instead of acting on a guess.
 */
export function storedAccess(value: unknown): Access | undefined {
  if (value === undefined) return undefined;
  try { return normalize(value); }
  catch { return presets.ask; }
}
