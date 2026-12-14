// wrap.ts — the wrap business for a work item with no bundle (polyforge#286 dev.29 C5; Go: internal/polyforge/cli/
// verbs_daemon.go hubWrapNoBundle): a ticket with no bundle never has a station job, so aihub records the verdict.
// `pf wrap` calls it when the station answers nothing; the rendering stays with the CLI.

import { type AihubClient } from '@polyforge/hub';
import { api, wistatus } from '@polyforge/contract/host';
import { asPfError, PfError } from '@polyforge/kernel';
import { displayName } from '@polyforge/workitem';

type RawJSON = Buffer;

/** The no-bundle wrap's outcome: done=false leaves the station's error standing; raw is aihub's answer for the CLI to render. */
export interface WrapNoBundleResult {
  done: boolean;
  err?: unknown;
  raw: RawJSON | null;
}

/**
 * Go hubWrapNoBundle: an open work item with no bundle never has a station
 * job, so aihub records the verdict. done=false leaves the station's error
 * standing (an execution ticket, a failed read, a step — step agents hold no
 * aihub access).
 */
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
