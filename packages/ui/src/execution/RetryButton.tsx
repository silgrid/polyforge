import { useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { Button } from '@polyforge/ui/kit/components';

/** 「重试」 of a ticket that did not start or whose butler is down: focus stays on it while it runs, a refusal shows beside it. */
export function RetryButton({ name, run, onDone }: { name: string; run: () => Promise<unknown>; onDone?: () => void }) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  const busy = useRef(false);
  async function retry() {
    if (busy.current) return;
    busy.current = true;
    setState({ busy: true });
    try { await run(); setState({}); } catch (error) { setState({ error: errorText(error) }); }
    finally { busy.current = false; onDone?.(); }
  }
  return <span className="run-retry">
    <Button size="small" aria-label={`重试 ${name}`} aria-disabled={state.busy} onClick={() => void retry()}>
      {state.busy ? '正在重试…' : '重试'}</Button>
    {state.error && <span className="run-error" role="alert">{state.error}</span>}
  </span>;
}
