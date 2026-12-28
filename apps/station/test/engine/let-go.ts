import type { Connection } from '@polyforge/execution';

/** Lets a stopped ticket's claim go, as an earlier host did on a park without a question; AIHub has such tickets. */
export async function letGo({ client, claims }: Connection, wi: string): Promise<void> {
  await client.sessionEnd(wi, { session_id: claims.sessionID(wi)!, status: 'parked', note: 'parked' });
  claims.forget(wi);
}
