import { type AihubClient } from '@polyforge/hub';
import { api, wistatus } from '@polyforge/contract/host';

type RawJSON = Buffer;

/** done=false leaves the station's error standing. */
export interface HubWrapResult {
  done: boolean;
  err?: unknown;
  raw: RawJSON | null;
}

/** A ticket with no bundle never has a station job, and a parked one no session, so aihub closes them. Step agents hold no aihub access. */
export async function hubWrap(hub: AihubClient, step: string, id: string, note: string): Promise<HubWrapResult> {
  if (step !== '') return { done: false, raw: null };
  let wi: api.WorkItem;
  try {
    wi = (await hub.getWorkItem(id)) ?? ({} as api.WorkItem);
  } catch {
    return { done: false, raw: null };
  }
  if (wi.status !== wistatus.StatusParked && (wi.bundle_name || !wistatus.PrepStatuses.includes(wi.status ?? ''))) return { done: false, raw: null };
  try {
    return { done: true, raw: await hub.wrapWorkItem(id, { note }) };
  } catch (e) {
    return { done: true, raw: null, err: e };
  }
}
