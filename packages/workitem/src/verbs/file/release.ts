import { ReleaseBundle } from '@polyforge/contract/host';
import type { Op, WorkContext } from '../context.ts';

type VersionCheck = Awaited<ReturnType<WorkContext['versionCheck']>>;

/**
 * A maintainer's release confirmation: the gate is judged again, then the release lane bound and needs_owner → ready in
 * one PATCH. While an item fails, or the ticket does not wait on it, only the report is answered.
 */
export const fileReleaseConfirm: Op<{ ref: string; now: number }, { check: VersionCheck; raw: Buffer | null }> = async (ctx, { ref, now }) => {
  const check = await ctx.versionCheck(ctx.hub, ref, now);
  if (check.plan === null) throw new Error(`file release confirm: ${ref} is no version ticket (it carries no release attrs)`);
  if (!check.result.pass || check.ticket.status !== 'needs_owner') return { check, raw: null };
  const raw = await ctx.hub.patchWorkItem(check.ticket.id, {
    bundle_name: ReleaseBundle,
    transition: { from: 'needs_owner', to: 'ready', note: '维护者确认发版' },
  });
  return { check, raw: raw ?? Buffer.alloc(0) };
};
