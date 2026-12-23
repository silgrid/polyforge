import { useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { Button } from '@polyforge/ui/kit/components';

/**
 * 「重试」 of a ticket that did not start or whose butler is down: focus stays on it while it runs, a refusal shows beside
 * it. It stays busy until `onDone` has read what came of it, so a second press sends nothing again.
 */
export function RetryButton({ name, run, onDone }: { name: string; run: () => Promise<unknown>; onDone?: () => unknown }) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  const busy = useRef(false);
  async function retry() {
    if (busy.current) return;
    busy.current = true;
    setState({ busy: true });
    let error: string | undefined;
    try { await run(); } catch (reason) { error = errorText(reason); }
    try { await onDone?.(); } finally { busy.current = false; setState(error === undefined ? {} : { error }); }
  }
  return <span className="run-retry">
    <Button size="small" aria-label={`重试 ${name}`} aria-disabled={state.busy} onClick={() => void retry()}>
      {state.busy ? '正在重试…' : '重试'}</Button>
    {state.error && <span className="run-error" role="alert">{state.error}</span>}
  </span>;
}
