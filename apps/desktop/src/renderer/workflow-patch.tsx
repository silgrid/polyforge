import { useEffect, useState } from 'react';
import { errorText } from '../../../../packages/contract/src/index.ts';
import { SessionIcon } from '@polyforge/ui/kit/components';
import type { ToolCardRender } from '@polyforge/ui/session/pane';
import type { ToolRun } from '@polyforge/ui/session/model';
import { ErrorDetail } from '@polyforge/ui/kit/components';
import { draftDiff, readDraft } from './workflow-client.ts';
import type { FileDiff } from './workflow-client.ts';
import { patchOutcome, patchSummary, patchSummaryText } from './workflow-model.ts';
import type { PatchOutcome, PatchSummary } from './workflow-model.ts';
import { DiffView } from './workflow-parts.tsx';
import { connectionLost } from '@polyforge/ui/kit/browser';
import { useAfterOutage } from '@polyforge/ui/kit/browser';

// A patch's two revs never change once made: their summary is read once per page.
const summaries = new Map<string, Promise<PatchSummary>>();

function summaryOf(draftId: string, from: number, to: number): Promise<PatchSummary> {
  const key = `${draftId}:${from}:${to}`;
  let read = summaries.get(key);
  if (!read) {
    read = Promise.all([readDraft(draftId, undefined, from), readDraft(draftId, undefined, to)]).then(([a, b]) => patchSummary(a.rev, b.rev));
    read.catch(() => summaries.delete(key));
    summaries.set(key, read);
  }
  return read;
}

/**
 * The workflow editor's cards for its session's patches (WF design §2.4): 「补丁 rev N → N+1」 with what the patch
 * changed — its steps and their keys, the lane's keys, its files — the diff once opened, and each step a link to it on
 * the DAG (`onStep`); a refused patch says the rev stayed and why. Any other call keeps the session's regular card.
 */
export function patchCards(draftId: string, onStep: (id: string) => void): ToolCardRender {
  return run => {
    const outcome = patchOutcome(run);
    return outcome && <PatchCard key={run.key} run={run} outcome={outcome} draftId={draftId} onStep={onStep} />;
  };
}

function PatchCard({ run, outcome, draftId, onStep }: { run: ToolRun; outcome: PatchOutcome; draftId: string; onStep: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [summary, setSummary] = useState<{ value?: PatchSummary; error?: string }>({});
  const accepted = outcome.kind === 'accepted' ? outcome : undefined;
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    if (!accepted) return;
    let live = true;
    summaryOf(draftId, accepted.from, accepted.to).then(value => { if (live) setSummary({ value }); },
      error => {
        if (!live) return;
        if (connectionLost(error)) outage.lost();
        else setSummary({ error: errorText(error) });
      });
    return () => { live = false; };
  }, [draftId, accepted?.from, accepted?.to, outage.again]); // eslint-disable-line react-hooks/exhaustive-deps
  const note = typeof run.args?.note === 'string' ? run.args.note.trim() : '';
  const title = accepted ? `补丁 rev ${accepted.from} → ${accepted.to}` : `补丁被拒 · rev 仍为 ${(outcome as { rev: number }).rev}`;
  const preview = accepted ? summary.value ? patchSummaryText(summary.value) : summary.error ? '读不到改动摘要' : '正在读取改动…'
    : outcome.notes[0] ?? note;
  return <details className="session-tool wf-patch" data-kind="workflow-patch" data-tool-key={run.key} data-state={accepted ? 'success' : 'error'}
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <span className="session-tool-label"><SessionIcon name="document" /><span>{title}</span></span>
      {preview && <span className="session-tool-preview">{preview}</span>}
      <span className="session-tool-status">{accepted ? '已校验' : '被拒'}</span>
      <SessionIcon name="down" />
    </summary>
    <div className="session-tool-body">
      {note && <p className="wf-patch-note">说明：{note}</p>}
      {accepted && summary.error && <ErrorDetail>{`读不到 rev ${accepted.from} 与 rev ${accepted.to}：${summary.error}`}</ErrorDetail>}
      {summary.value && summary.value.steps.length > 0 && <ul className="wf-patch-steps" aria-label="改动的步骤">
        {summary.value.steps.map(step => <li key={step.id} data-change={step.change}>
          {step.change === 'removed' ? <code>{step.id}</code>
            : <button type="button" className="shell-button wf-link" aria-label={`在步骤图中查看 ${step.id}`} onClick={() => onStep(step.id)}>
              <code>{step.id}</code></button>}
          <span>{step.change === 'added' ? '新增' : step.change === 'removed' ? '删除' : `改了 ${step.fields.join('、')}`}</span>
        </li>)}
      </ul>}
      {summary.value && summary.value.lane.length > 0 && <p>工作流：改了 {summary.value.lane.join('、')}</p>}
      {accepted && open && <PatchDiff draftId={draftId} from={accepted.from} to={accepted.to} />}
      {outcome.notes.length > 0 && <ul className="wf-patch-notes" aria-label={accepted ? '校验提示' : '被拒原因'}>
        {outcome.notes.map((line, index) => <li key={index}>{line}</li>)}</ul>}
    </div>
  </details>;
}

/** The patch's file diffs, read when its card first opens. */
function PatchDiff({ draftId, from, to }: { draftId: string; from: number; to: number }) {
  const [read, setRead] = useState<{ files?: FileDiff[]; error?: string }>({});
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    let live = true;
    draftDiff(draftId, from, to).then(files => { if (live) setRead({ files }); }, error => {
      if (!live) return;
      if (connectionLost(error)) outage.lost();
      else setRead({ error: errorText(error) });
    });
    return () => { live = false; };
  }, [draftId, from, to, outage.again]);
  return read.error ? <ErrorDetail>{`读不到改动：${read.error}`}</ErrorDetail>
    : read.files ? <DiffView files={read.files} label={`rev ${from} → ${to} 的改动`} /> : <p className="wf-muted" role="status">正在读取改动…</p>;
}
