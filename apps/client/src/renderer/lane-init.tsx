import { useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { Button, ErrorDetail } from './ui/index.ts';
import { initLanes, laneInitText } from './workflow-client.ts';

/**
 * 初始化车道: one click copies the official lanes this host's release names from the workflow market into each AIHub the
 * host's workspaces map and installs them for every project (POST /api/workflow-market/init). A host ships no lanes, so
 * this is how it gets its first ones; what each AIHub got, or why not, is said under the button.
 */
export function LaneInitButton({ onDone, size, kind = 'primary' }: { onDone?: () => void; size?: 'small'; kind?: 'primary' | 'secondary' }) {
  const [state, setState] = useState<{ busy?: true; lines?: string[]; error?: string }>({});
  async function run() {
    setState({ busy: true });
    try {
      const done = await initLanes();
      setState({ lines: laneInitText(done) });
      onDone?.();
    } catch (error) {
      setState({ error: errorText(error) });
    }
  }
  return <div className="lane-init">
    <Button className="lane-init-run" size={size} kind={kind === 'primary' ? 'primary' : undefined} disabled={state.busy} aria-busy={state.busy}
      onClick={() => void run()}>{state.busy ? '正在初始化车道…' : '初始化车道'}</Button>
    {state.lines && <div role="status">{state.lines.length ? state.lines.map(line => <p key={line}>{line}</p>) : <p>官方工作流都已安装。</p>}</div>}
    {state.error && <ErrorDetail detail={state.error}>没有初始化车道。</ErrorDetail>}
  </div>;
}
