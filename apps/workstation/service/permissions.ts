import { allowAll, available, normalize, presetIds, presetOf, presets, sameAccess } from '@polyforge/harness/access';
import type { Access, AccessStrengths, Action, PresetId, ReasonCode } from '@polyforge/harness/access';
import type { AccessCapability } from './adapters/types.ts';
import { HttpError } from './http.ts';

type Harness = 'pi' | 'claude';

// ---------------------------------------------------------------------------------------------------------------------
// What the pages show of a point (GET/POST /api/sessions/<id>/permissions, /api/settings/session-defaults): the host
// words each point for its harness — the client keeps no text of its own (auth-model §2.5).

/** A point as a page shows it: its preset (or 自定义), the strength tag, what it lets the session do here, the point. */
export type PermissionChoice = { id: PresetId | 'custom'; label: string; tag?: '软约束' | '隔离'; description: string; access: Access };
/** A preset on one harness: whether this host can start it, why not, and how each dimension is enforced. */
export type PermissionPreset = PermissionChoice & { available: boolean; reason?: string; strengths: AccessStrengths };

const labels: Readonly<Record<PresetId | 'custom', string>> = {
  'allow-all': '全部放行', ask: '按需确认', guard: '防误操作', workspace: '项目内隔离', 'read-only': '只读隔离', custom: '自定义',
};
const actionNames: Readonly<Record<string, string>> = { push: 'push', destructive: '删除类命令', install: '装包命令' };
const actions = (list: readonly Action[]) => list.map(action => actionNames[action] ?? `「${action.slice('cmd:'.length)}」`).join('、');
// The structured reasons a point cannot be chosen for (@polyforge/harness/access available); the rest are caveats the
// description already says.
const reasonText: Partial<Record<ReasonCode, string>> = {
  'hard-needs-limited-files': '隔离须限定写入范围。',
  'hard-needs-network-off': '隔离须断网。',
};
const noCapability = '运行时未报告可选的权限。';

/** What `access` lets a session do on `harness`, in one or two sentences. */
function describe(harness: Harness, access: Access): string {
  const { autonomy, files, network, confirm, deny, enforce } = access;
  if (enforce === 'hard') {
    // The restricted profiles: the isolated file tools only. Claude asks before each of their calls (claude.ts approveRequest).
    const asks = harness === 'claude' ? files === 'read-only' ? '每次读取前先问你' : '每次读写前先问你'
      : files === 'read-only' ? '' : autonomy === 'ask' ? '修改前先问你' : '可直接修改';
    return files === 'read-only' ? `只能读取项目文件${asks ? `，${asks}` : ''}；不能修改、运行命令或联网。`
      : `只能访问项目文件，${asks}；不能运行命令或联网。`;
  }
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

/** A point as a page shows it on `harness`. */
export function permissionChoice(harness: Harness, access: Access): PermissionChoice {
  const id = presetOf(access);
  const tag = id === 'allow-all' ? undefined : access.enforce === 'hard' ? '隔离' : '软约束';
  return { id, label: labels[id], ...(tag ? { tag } : {}), description: describe(harness, access), access };
}

/**
 * Why `access` cannot start on `harness` here, worded; undefined when it can. The model's own rule first (a point no
 * harness carries), then the host's (`capability`, the adapter's accessCapability; none: only 全部放行).
 */
export function permissionRefusal(harness: Harness, access: Access, capability: AccessCapability | undefined): string | undefined {
  if (sameAccess(access, allowAll)) return;
  const { reasons } = available(harness, access);
  if (reasons.length) return reasons.map(reason => reasonText[reason] ?? reason).join('');
  return capability ? capability.refusal(access) : noCapability;
}

/** The five presets on `harness`, each with whether this host can start it. */
export function permissionPresets(harness: Harness, capability: AccessCapability | undefined): PermissionPreset[] {
  return presetIds.map(id => {
    const reason = permissionRefusal(harness, presets[id], capability);
    return { ...permissionChoice(harness, presets[id]), available: !reason, ...(reason ? { reason } : {}),
      strengths: available(harness, presets[id]).strengths };
  });
}

/**
 * A posted point (`{access: <point> | null}`): normalized, null as 全部放行. Throws 400 with what does not read. Only the
 * host login cookie reaches the routes that take one; a step agent holds no cookie.
 */
export function postedAccess(input: Record<string, unknown>, keys: readonly string[]): Access {
  if (Object.keys(input).length !== keys.length || !keys.every(key => Object.hasOwn(input, key))) {
    throw new HttpError(400, 'Expected an authorization point or null.', { accepted: false });
  }
  if (input.access === null) return allowAll;
  try { return normalize(input.access); }
  catch (error) { throw new HttpError(400, `Expected an authorization point or null: ${(error as Error).message}.`, { accepted: false }); }
}

export type PermissionProfile = 'confirm' | 'workspace' | 'read-only';

export function isPermissionProfile(value: unknown): value is PermissionProfile {
  return value === 'confirm' || value === 'workspace' || value === 'read-only';
}

// ---------------------------------------------------------------------------------------------------------------------
// The rollback bridge to dev.30 (auth-model §3.2, OD-AM10). dev.30 keeps a session's permission and a harness's
// new-session default as `permissionProfile`; dev.31 keeps the point itself (`access`) and writes beside it a profile
// dev.30 reads, the same or stricter there. Transitional, for the rollback to dev.30 only: delete these functions — and
// the `permissionProfile` key with them — when v0.3.0 (the release) ships; the old key is then an unknown key nobody reads.

// dev.30's Pi 按需确认: the isolated workspace file tools, each write asked first (OD-AM4 keeps the old sessions on it).
const piConfirm: Access = Object.freeze({ ...presets.workspace, autonomy: 'ask' });

/** T1: the point a dev.30 profile ran, exactly; undefined (no profile) is 全部放行. */
export function accessFromProfile(harness: 'pi' | 'claude', profile: PermissionProfile | undefined): Access | undefined {
  if (profile === undefined) return undefined;
  if (profile === 'confirm') return harness === 'pi' ? piConfirm : presets.ask;
  return presets[profile];
}

/**
 * T2: the dev.30 profile written beside `access`, the same or stricter there. Any soft point but 全部放行 → 按需确认
 * (dev.30 asks before every change; on Pi that is the isolated profile, which refuses to start on a model it does not
 * support — failing closed); a hard point → its isolated profile, Pi's asking one when the point asks.
 */
export function rollbackProfile(harness: 'pi' | 'claude', access: Access | undefined): PermissionProfile | undefined {
  if (access === undefined || sameAccess(access, allowAll)) return undefined;
  if (access.enforce === 'soft') return 'confirm';
  if (access.files !== 'workspace') return 'read-only';
  return harness === 'pi' && access.autonomy === 'ask' ? 'confirm' : 'workspace';
}

/**
 * T3: the point a stored record holds — its `access` while the profile beside it is still that point's projection;
 * otherwise dev.30 wrote the profile during a rollback (changed, cleared, or set where no point was), and the owner's
 * last choice is that profile, which T1 maps.
 */
export function storedAccess(harness: 'pi' | 'claude', access: Access | undefined, profile: PermissionProfile | undefined): Access | undefined {
  if (access !== undefined && rollbackProfile(harness, access) === profile) return access;
  return accessFromProfile(harness, profile);
}

/**
 * Whether a point is verified against the installed Harness at launch: a hard one, which runs the restricted profile
 * (adapters/claude-restricted.ts, pi-restricted.ts).
 */
export function needsAttestation(access: Access | undefined): boolean {
  return access?.enforce === 'hard';
}

/**
 * Why updating `harness` in place is refused, if it is. Pi's restricted profiles take any 1.x from 1.4.0 on and an update
 * stays within 1.x; Claude's need their one verified version, so the saved new-session default or an open session that
 * would resume with a hard point holds the update back. An archived one does not: restored after an update, its start
 * refuses that profile and says how to go on (claude-restricted.ts prepareRestrictedClaude).
 */
export function harnessUpdateBlock(harness: 'pi' | 'claude', defaultAccess: Access | undefined,
  sessions: Iterable<{ harness: 'pi' | 'claude'; access?: Access; archived?: boolean }>): string | undefined {
  if (harness === 'pi') return;
  if (needsAttestation(defaultAccess)) return 'Harness update would make the saved default permission profile unavailable.';
  for (const session of sessions) {
    if (session.harness === harness && !session.archived && needsAttestation(session.access)) {
      return 'Harness update would make an existing session’s saved permission profile unavailable for resume.';
    }
  }
}
