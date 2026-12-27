// The shell's workspace read for the fixtures that mount a data view without the shell: useDesktop's, over the page's own fetch.
import { workspaceIndex } from '@polyforge/contract';
import type { Transport } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';
import type { ScopeWorkspaces } from '@polyforge/ui/kit/components';
import { useWorkspaceRead } from '@polyforge/ui/workspace';

const transport = { call: async () => ({ ok: true, value: workspaceIndex(await hostJson('/api/workspaces')) }) } as unknown as Transport;

/** `changed`: an operation on the host changed the workspaces or a Cell. */
export function useFixtureWorkspaces(connected = true): ScopeWorkspaces & { changed: () => void } {
  const { state, revision, load } = useWorkspaceRead(transport, connected ? 'fixture' : undefined);
  return { index: state?.index, error: state?.error, revision, reload: () => void load('fixture'), changed: () => void load('fixture', true) };
}
