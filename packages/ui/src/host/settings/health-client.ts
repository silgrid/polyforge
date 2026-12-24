// 设置 › 主机 › 健康检查 as the page reads it: GET/POST /api/host/health (packages/host/src/host-health.ts: the last
// check, pf --json doctor's report with its rows' items, the host's services, Tailscale, the download origins, the
// state and install disks and the host's umask). The shapes are that route's answers, kept in step by the tests on each
// side (desktop/test/health-rows.test.ts and the spec).
import { hostJson } from '@polyforge/ui/kit/browser';
import { object } from '@polyforge/contract';

export type DoctorStatus = 'pass' | 'fail' | 'warn' | 'skip';
/** One part of a doctor row (pf doctor --json `items`): a tool it probed or resolved. */
export type DoctorItem = { subject?: string; name: string; status: 'pass' | 'fail' | 'warn'; detail?: string; hint?: string };
export type DoctorRow = { name: string; status: DoctorStatus; detail: string; cell?: string; items?: DoctorItem[] };
export type DoctorHarness = { found: boolean; version?: string; min_version?: string; version_error?: string };
export type HealthReport = { ok: boolean; checks: DoctorRow[]; harnesses?: Record<string, DoctorHarness> };
export type OriginId = 'npm' | 'github';
export type HealthOrigin = { id: OriginId; host: string; ok: boolean; message?: string };
export type HealthDisk = { totalBytes: number; usedBytes: number; availableBytes: number };
const activeStates = ['active', 'inactive', 'failed', 'transitioning', 'not-found', 'unknown'] as const;
export type UnitHealth = { active: typeof activeStates[number]; enabled: boolean | null };
export type NativeServices = { supervisor?: UnitHealth; aihub: UnitHealth; station: UnitHealth; hold: boolean | null; unfinished: boolean | null };
// The Mac host's own node ships with the Bundle and cannot be missing: an unreadable answer is a state, not an absence.
const tailscaleStates = ['unavailable', 'signed-out', 'not-running', 'no-certificate',
  'serve-unavailable', 'serve-not-ready', 'serving'] as const;
export type TailscaleHealth = typeof tailscaleStates[number];
/** The harnesses' Node (harnesses.ts nodeView): PATH's node and npm, and what each installed harness asks for. */
export type HarnessNodeHealth = { node?: string; version?: string; npm?: string; error?: string;
  requirements: { harness: 'pi' | 'claude'; range: string; ok?: boolean }[] };
/** A bundled skill the host did not link (session-skills.ts): the operator's own copy kept, or a link it could not make. */
export type SkillProblem = { skill: string; place: string; outcome: 'kept' | 'failed' };
export type HealthRun = {
  id: string; state: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: string; elapsedMs: number;
  doctor?: HealthReport; origins?: HealthOrigin[]; disk?: HealthDisk;
  services?: NativeServices; tailscale?: TailscaleHealth; installDisk?: HealthDisk;
  /** The host's own certificate's remaining days (host-health.ts); absent when it cannot be read. */
  certExpiry?: number;
  /** The host's umask, four octal digits (host-health.ts). */
  umask?: string;
  /** A Mac without the Xcode command line tools (host-health.ts); absent otherwise. */
  xcodeToolsMissing?: true;
  harnessNode?: HarnessNodeHealth;
  skills?: SkillProblem[];
  error?: string; detail?: string;
};

export type HealthRequest = { action: 'run' | 'cancel' };

export const healthPath = '/api/host/health';

/** GET /api/host/health's answer: the last check, or undefined when there is none; throws when it is no answer. */
export function healthRunOf(value: unknown): HealthRun | undefined {
  const doc = object(value);
  if (!doc) throw new Error('主机返回了无效的健康检查结果。');
  if (doc.run === undefined) return;
  return doc.run as HealthRun;
}

export async function healthCall(body?: HealthRequest, signal?: AbortSignal): Promise<HealthRun | undefined> {
  return healthRunOf(await hostJson(healthPath, body ? { method: 'POST', body, signal } : { signal }));
}
