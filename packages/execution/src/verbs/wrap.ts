import { type AihubClient } from '@polyforge/hub';
import { api, wistatus } from '@polyforge/contract/host';
import { asPfError, PfError } from '@polyforge/kernel';
import { displayName } from '@polyforge/workitem';

type RawJSON = Buffer;

/** done=false leaves the station's error standing. */
export interface WrapNoBundleResult {
  done: boolean;
  err?: unknown;
  raw: RawJSON | null;
}

/** A ticket with no bundle never has a station job, so aihub records the verdict. Step agents hold no aihub access. */
export async function hubWrapNoBundle(hub: AihubClient, step: string, id: string, note: string): Promise<WrapNoBundleResult> {
  if (step !== '') return { done: false, raw: null };
  let wi: api.WorkItem;
  try {
    wi = (await hub.getWorkItem(id)) ?? ({} as api.WorkItem);
  } catch {
    return { done: false, raw: null };
  }
  if (wi.bundle_name !== null && wi.bundle_name !== undefined && wi.bundle_name !== '') return { done: false, raw: null };
  if (!wistatus.PrepStatuses.includes(wi.status ?? '') && wi.status !== wistatus.StatusParked) return { done: false, raw: null };
  let raw: RawJSON | null;
  try {
    raw = await hub.wrapWorkItem(id, { note });
  } catch (e) {
    const ae = asPfError(e);
    if (ae?.code === 'HTTP-404') {
      return { done: true, raw: null, err: new PfError(ae.code, `${displayName(wi.slug, id)} has no bundle, so aihub wraps it, but this aihub has no wrap route for it (older than this pf) — upgrade aihub first, then retry`) };
    }
    return { done: true, raw: null, err: e };
  }
  return { done: true, raw };
}
