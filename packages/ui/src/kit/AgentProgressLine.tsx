import { progressWords } from '@polyforge/contract';
import type { AgentProgress } from '@polyforge/contract';
import { roundStates } from './agent-party.ts';
import { useNow } from './session-time.ts';
import './agent-progress.css';

export function AgentProgressLine({ progress, whole }: { progress?: AgentProgress; whole?: boolean }) {
  const now = useNow(60_000, progress !== undefined);
  return <span className="agent-progress" data-state={progress?.state} data-whole={whole || undefined}>
    <span>{progress ? progressWords(progress, now) : roundStates.waiting}
      {whole && progress?.tools ? <> · <span>用了 {progress.tools} 次工具</span></> : null}</span>
    {progress?.said && <span className="agent-said">「{progress.said}」</span>}
  </span>;
}
