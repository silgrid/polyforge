import { useRef, useState } from 'react';
import { errorText, workspaceIndex } from '@polyforge/contract';
import type { Workspace } from '@polyforge/contract';
import { hostJson } from './host-login.ts';
import { Button, useClosed } from './ui/index.ts';
import './session-opening.css';

/**
 * 「在会话里建」, 「在会话里聊」 and 「开聊」: `start` opens the session, `notes` says why none opened or offers the workspaces.
 * `draft`: the session's first words as they stand when it opens, a workspace picked later included.
 */
export function useSessionOpening(open: ((workspace: string, draft: string) => void) | undefined, label: string, draft: string) {
  const closed = useClosed();
  const words = useRef(draft);
  words.current = draft;
  /** The start being answered; a reset leaves an earlier one unanswered. */
  const asked = useRef(0);
  const [state, setState] = useState<{ reading?: true; choices?: Workspace[]; project?: string; note?: string }>({});
  const openAt = (path: string) => { setState({}); open?.(path, words.current); };
  /**
   * The workspaces of this host that map the AIHub·项目, read now (a binding may have changed since the page read them):
   * none says so and opens nothing, one opens at once, several are offered.
   */
  async function start(profile: string, project: string) {
    const ask = ++asked.current;
    const gone = () => closed.current || ask !== asked.current;
    setState({ reading: true });
    let found: Workspace[];
    try {
      found = workspaceIndex(await hostJson('/api/workspaces')).workspaces
        .filter(row => !row.disabled && row.bindings.some(binding => binding.profile === profile && binding.projects.includes(project)));
    } catch (error) {
      if (!gone()) setState({ note: `无法读取这台主机的工作空间：${errorText(error)}` });
      return;
    }
    if (gone()) return;
    if (!found.length) setState({ note: `项目 ${project} 还没有绑定到这台主机的工作空间，请先在「设置 › 工作空间」里绑定，再${label}。` });
    else if (found.length === 1) openAt(found[0].path);
    else setState({ choices: found, project });
  }
  const notes = <>
    {state.note && <p className="session-opening-note" role="alert">{state.note}</p>}
    {state.choices && <div className="session-opening-choices" role="group" aria-label="选择在哪个工作空间开会话">
      <p>项目 {state.project} 绑定在这台主机的多个工作空间，选一个开会话：</p>
      {state.choices.map(row => <Button key={row.path} size="small" title={row.path} onClick={() => openAt(row.path)}>{row.name}</Button>)}
    </div>}
  </>;
  return { start, notes, reading: Boolean(state.reading), reset: () => { asked.current++; setState({}); } };
}
