import { useState } from 'react';
import { errorText, laneTrialWords, type LaneTrial, type LaneTrialPath, type LaneTrialRow } from '@polyforge/contract';
import { Button, ErrorDetail } from '../kit/components/index.ts';
import './trial.css';

const statusText: Record<LaneTrialRow['status'], string> = { pass: '通过', fail: '没通过', na: '不适用' };
const statusTone: Record<LaneTrialRow['status'], string | undefined> = { pass: 'green', fail: 'red', na: undefined };
const endText = { done: '走到完成', ask: '走到停下来问人', fail: '走到失败停下' };

type TrialRun = { hash: string; busy?: boolean; trial?: LaneTrial; error?: string; path?: LaneTrialPath };

export function useTrial(hash: string | undefined) {
  const [state, setState] = useState<TrialRun>();
  const run = state && state.hash === hash ? state : undefined;
  const shown = run?.trial?.paths.find(item => item.path === run.path);
  function start(at: string, read: () => Promise<LaneTrial>) {
    const settle = (next: Omit<TrialRun, 'hash'>) => setState(current => current?.hash === at ? { hash: at, ...next } : current);
    setState(current => ({ ...(current?.hash === at ? current : { hash: at }), busy: true }));
    read().then(trial => settle({ trial, path: (trial.paths.find(item => item.status === 'fail') ?? trial.paths[0])?.path }),
      error => settle({ error: errorText(error) }));
  }
  return { run, start, row: shown?.status === 'na' ? undefined : shown,
    choose: (path: LaneTrialPath) => setState(current => current && { ...current, path }) };
}

function headline({ ok, missing, paths, problems }: LaneTrial) {
  if (missing) return '还没有试跑数据';
  if (ok) return '试跑：四种情况都对得上';
  if (!paths.length) return '试跑：试跑数据读不出来';
  const counts = (['pass', 'fail', 'na'] as const).flatMap(status => {
    const count = paths.filter(item => item.status === status).length;
    return count ? [`${count} 条${statusText[status]}`] : [];
  });
  return `试跑：${counts.join('，')}${paths.some(item => item.status === 'fail') ? '' : `，另有 ${problems.length} 处没对上`}`;
}

function Reasons({ title, lines }: { title: string; lines: string[] }) {
  if (!lines.length) return null;
  return <div><p>{title}：</p><ul aria-label={title}>{lines.map((line, index) => <li key={index}>{line}</li>)}</ul></div>;
}

export function TrialResult({ run, onPath, onAsk, readOnly }: {
  run: TrialRun | undefined; onPath: (path: LaneTrialPath) => void; onAsk?: (trial: LaneTrial) => void; readOnly?: boolean;
}) {
  if (run?.error) return <ErrorDetail>{`试跑没有跑完：${run.error}`}</ErrorDetail>;
  if (!run?.trial) return null;
  const { trial } = run, row = trial.paths.find(item => item.path === run.path);
  const words = laneTrialWords(trial);
  const ask = `让 AI ${trial.missing ? '准备' : '改'}`;
  return <section className="wf-trial" aria-label="试跑结果">
    <p role="status" className="wf-trial-head" data-tone={trial.missing ? undefined : trial.ok ? 'green' : 'red'}>{headline(trial)}</p>
    {trial.paths.length > 0 && <div className="wf-trial-paths" role="group" aria-label="试跑的四种情况">
      {trial.paths.map(item => <Button key={item.path} aria-pressed={item.path === run.path} onClick={() => onPath(item.path)}>
        {words.paths[item.path]} <span className="pf-tag" data-tone={statusTone[item.status]}>{statusText[item.status]}</span></Button>)}
    </div>}
    {row && <p>{row.status === 'na' ? row.reason : row.status === 'pass' ? endText[row.end ?? 'done'] : row.at && `停在 ${row.at}`}</p>}
    <Reasons title={words.engine} lines={row?.engine ?? []}/>
    <Reasons title="试跑另查的" lines={[...trial.problems, ...row?.extra ?? []]}/>
    {!trial.ok && (readOnly ? <p>{`在电脑上打开，${ask}`}</p> : onAsk && <Button kind="primary" onClick={() => onAsk(trial)}>{ask}</Button>)}
    <small>{`${words.checked}没有查：${words.unchecked}。`}</small>
  </section>;
}
