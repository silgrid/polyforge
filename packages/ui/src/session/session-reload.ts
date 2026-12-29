import { errorText } from '@polyforge/contract';
import type { Transport } from '@polyforge/contract';
import { call } from '../kit/transport.ts';
import { toast } from '../kit/ui/index.ts';

const listeners = new Set<(id: string) => void>();

export function onSessionReloaded(listener: (id: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export async function reloadSession(transport: Transport, key: string, id: string): Promise<void> {
  toast('正在重新加载…');
  try {
    await call(transport, 'reloadSession', { key, id });
    for (const listener of listeners) listener(id);
  } catch (error) { toast(errorText(error), { tone: 'error' }); }
}
