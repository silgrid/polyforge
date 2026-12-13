import { useState } from 'react';
import { errorText } from '../../../../packages/contract/src/index.ts';
import { HostError, hostJson, writeRefused } from '@polyforge/ui/kit/browser';
import { Button, ErrorDetail, toast } from '@polyforge/ui/kit/components';

/**
 * A work item waiting on a person (needs_owner) moved on to ready: the host's `POST /api/polyforge/prep` confirm, the
 * in-process `pf file analysis confirm` — every recommendation written into 「已定」, `approve` a maintainer's approval
 * of an AI-started ticket, `bundle` the lane bound in the same write. Any page that lets a person release such a work
 * item uses this one write and this one button, so the refusals read the same everywhere.
 */
export type PrepTarget = { wi: string; profile: string; workspace?: string };

export function prepRequest(target: PrepTarget, action: 'confirm' | 'answer', extra: { text?: string; approve?: boolean; bundle?: string } = {}) {
  const { wi, profile, workspace } = target;
  return hostJson('/api/polyforge/prep', { method: 'POST', body: {
    wi, profile, ...(workspace ? { workspace } : {}), action,
    ...(extra.text !== undefined ? { text: extra.text } : {}), ...(extra.approve ? { approve: true } : {}), ...(extra.bundle ? { bundle: extra.bundle } : {}),
  } });
}

/** Why a preparation decision wrote nothing: the person may not decide it, or the ticket moved on meanwhile; else the host's own words. */
export function prepRefusal(error: Error): string {
  const status = error instanceof HostError ? error.status : undefined;
  if (status === 403) return '只有工单的报告人、项目维护者或管理员能做这一步，什么都没有改。';
  if (status === 409) return '工单的状态已经变了，什么都没有改；请刷新后再看。';
  return '主机拒绝了这次操作，什么都没有改。';
}

/** A failed decision as the page shows it: refused (nothing written) or unknown (it may have been written). */
export function prepFailure(error: unknown): { error: string; detail?: string } {
  return writeRefused(error) ? { error: prepRefusal(error), detail: error.message } : { error: `无法确认是否已记下：${errorText(error)}` };
}

/**
 * The 「待人回答 → 就绪」 button: one click sends the confirm, toasts `done`, then `onReady`; a failure shows under the
 * button. `busy` reports a send in flight so a page can hold its other actions meanwhile.
 */
export function ReadyButton({ target, label, sendingLabel = '正在放行…', done, approve, bundle, disabled, onReady, onBusy }: {
  target: PrepTarget; label: string; sendingLabel?: string; done: string; approve?: boolean; bundle?: string; disabled?: boolean;
  onReady: () => void; onBusy?: (busy: boolean) => void;
}) {
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string }>({});
  async function send() {
    setState({ sending: true });
    onBusy?.(true);
    try {
      await prepRequest(target, 'confirm', { approve, bundle });
      toast(done);
      setState({});
      onReady();
    } catch (error) {
      setState(prepFailure(error));
    } finally {
      onBusy?.(false);
    }
  }
  return <>
    <Button kind="primary" size="small" disabled={Boolean(state.sending) || disabled} onClick={() => void send()}>
      {state.sending ? sendingLabel : label}</Button>
    {state.error && <ErrorDetail className="work-prep-ready-error" detail={state.detail}>{state.error}</ErrorDetail>}
  </>;
}
