import { effortLabel, harnessLabel } from '@polyforge/contract';
import type { CatalogModel, Session } from '@polyforge/contract';
import { clockMinute } from '../kit/format.ts';
import { Button, useAction } from '../kit/ui/index.ts';
import { modelDisplay } from '../models/model-label.ts';
import './model-out.css';

/** `models`: those of the session's own harness, for their names. */
export function ModelOut({ out: { tried, next }, harness, models, onNext }: {
  out: NonNullable<Session['modelOut']>; harness: Session['harness']; models: readonly CatalogModel[]; onNext: () => Promise<void>;
}) {
  const going = useAction();
  const reasons = tried.map(({ model, why, until }) => `${model.replace(/^[^（]+/, id => modelDisplay(models, { id }).name)}${
    until ? `${why}，${clockMinute(until)} 恢复` : `：${why.replace(/。$/, '')}`}`);
  const name = next && (next.model ? modelDisplay(models, next.model).name : '默认模型');
  return <div className="session-dialog session-model-out" role="group" aria-label="换一个模型">
    {next ? <>
      <p className="session-dialog-title">{reasons.join('；')}。换成备用接着做？</p>
      <p>{[name, harnessLabel(next.harness), next.effort && `Effort ${effortLabel(next.effort)}`].filter(Boolean).join(' · ')}。{next.harness === harness
        ? '还在这个会话里，前面说过的它都知道。' : '会换到一个新会话，它先读这里的记录再接着做；这个会话归档。'}</p>
      <div className="session-model-out-foot">
        <Button kind="primary" size="small" busy={going.busy} onClick={() => void going.run(onNext)}>换成 {name}</Button>
        <span>{tried.at(-1)!.until ? '不换也行：等恢复了再发消息。' : '不换也行：再发消息还用原来的模型。'}</span>
      </div>
      {going.error && <p role="alert">{going.error}</p>}
    </> : <>
      <p className="session-dialog-title">这个智能体的 {tried.length} 个模型现在都用不了</p>
      {reasons.map((reason, at) => <p key={at}>{reason}</p>)}
    </>}
  </div>;
}
