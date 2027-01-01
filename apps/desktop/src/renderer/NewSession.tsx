import { useState, type MouseEvent, type ReactNode } from 'react';
import { AgentMenu, useAgents } from '@polyforge/ui/session/agents';
import type { useDesktop } from './useDesktop.tsx';
import { Icon } from './pages/ShellIcon.tsx';

type Place = { state: ReturnType<typeof useDesktop>; pane: number; cwd?: string; onChosen?: () => void };

export function NewSession({ children, ...place }: Place & { children: (start: (event: MouseEvent<HTMLElement>) => void) => ReactNode }) {
  const { state, pane, cwd } = place;
  const [anchor, setAnchor] = useState<HTMLElement>();
  return <>
    {children(({ currentTarget }) => state.startHarness ? setAnchor(anchor ? undefined : currentTarget) : state.newSession(pane, cwd))}
    {anchor && <StartMenu {...place} anchor={anchor} onClose={() => setAnchor(undefined)} />}
  </>;
}

function StartMenu({ state, pane, cwd, onChosen, anchor, onClose }: Place & { anchor: HTMLElement; onClose: () => void }) {
  const { agents, timers } = useAgents(state.agentsClient);
  const here = cwd ?? state.contextCwd(pane);
  const open = state.registered.filter(item => !item.disabled);
  const inPlace = open.filter(item => item.path === here);
  return <AgentMenu anchor={anchor} icon={Icon} agents={agents} timers={timers} sessions={state.all}
    onClose={onClose} bare={cwd !== undefined}
    workspaces={cwd === undefined ? [...inPlace, ...open.filter(item => item.path !== here)] : inPlace}
    onPick={start => { onChosen?.(); state.newSession(pane, start ? start.cwd ?? cwd ?? state.root : cwd, undefined, start); }}
    onManage={() => { onChosen?.(); state.showAgents(); }} />;
}
