import { type AihubClient } from '@polyforge/hub';
import { api, wistatus } from '@polyforge/contract/host';

type RawJSON = Buffer;

export interface HubWrapResult {
  done: boolean;
  err?: unknown;
  raw: RawJSON | null;
}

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
