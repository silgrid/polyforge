import type { Connection } from '@polyforge/execution';

export async function letGo({ client, claims }: Connection, wi: string): Promise<void> {
  await client.sessionEnd(wi, { session_id: claims.sessionID(wi)!, status: 'parked', note: 'parked' });
  claims.forget(wi);
}
