// 模型与 harness (design v2 §7, dev.31): 现在在跑 — per harness and model, how many jobs run it now, how many of them wait
// out a rate-limit backoff and how many wait for an answer, from AIHub's live view (GET /api/dashboard/live, every 10 s).
// A model's row opens 执行 at running filtered by it. The 24-hour and version tables need dispatch records (v0.4 M1).
import type { DashboardLens, DashboardLive } from '@polyforge/shared';
import { byModel, laterText, liveUnsupportedText } from './model.ts';
import { GapNote, Loading, ReadError } from './parts.tsx';
import { DashboardReadError, dashboardPaths, readDashboard, refreshMs, usePolledRead } from './reads.ts';

/** GET /api/dashboard/live, checked for its two lists. */
async function readLive(path: string, signal: AbortSignal): Promise<DashboardLive> {
  const data = await readDashboard(path, signal) as Partial<DashboardLive>;
  if (!Array.isArray(data.jobs) || !Array.isArray(data.machines)) throw new DashboardReadError('主机返回了无效的实时数据。');
  return data as DashboardLive;
}

export function ModelsPage({ profile, lens, project, onModel, token }: {
  profile: string; lens: DashboardLens; project: string; onModel: (model: string) => void; token: number;
}) {
  const read = usePolledRead(dashboardPaths.live(profile, lens, project || undefined), readLive, refreshMs.live, token);
  const answer = read.value;
  const later = <p className="dash-foot">模型（24 小时）的派发、错误率、限流率与派发时长，harness 版本的失败率：{laterText({ since: 'v0.4 M1', why: '要派发记录' })}。</p>;
  if (!answer) return <div className="dash-models">{read.error
    ? <ReadError error={read.error} retry={read.refresh} what="无法读取实时数据" /> : <Loading what="实时数据" />}{later}</div>;
  if (answer.issue) return <div className="dash-models">
    <ReadError error={new DashboardReadError(answer.issue.error, undefined, answer.issue.detail)} retry={read.refresh} />{later}</div>;
  const rows = byModel(answer.jobs);
  return <div className="dash-models">
    <GapNote gap={answer} retry={read.refresh} />
    {read.error && <ReadError error={read.error} retry={read.refresh} what="刷新失败" />}
    <section className="dash-card" aria-labelledby="dash-models-now">
      <h3 className="dash-card-head" id="dash-models-now">现在在跑</h3>
      {answer.unsupported ? <p className="dash-empty">{liveUnsupportedText}。</p> : rows.length
        ? <table className="dash-table dash-compact" aria-labelledby="dash-models-now">
          <thead><tr><th scope="col">harness · 模型</th><th scope="col">在跑</th><th scope="col">限流中</th><th scope="col">等待答复</th></tr></thead>
          <tbody>{rows.map(row => <tr key={row.model}>
            <th scope="row" data-label="harness · 模型">{row.model === '未上报' ? row.model
              : <button type="button" className="dash-link" title="在「执行」中查看" onClick={() => onModel(row.model)}>{row.model}</button>}</th>
            <td data-label="在跑">{row.running}</td>
            <td data-label="限流中"><span className={row.throttled ? 'dash-bad' : undefined}>{row.throttled}</span></td>
            <td data-label="等待答复">{row.awaiting}</td>
          </tr>)}</tbody>
        </table> : <p className="dash-empty">没有向此 AIHub 上报的机器在执行你可见的工单。</p>}
      <p className="dash-foot">来自各机器的心跳实时摘要，最多每 10 秒更新；不上报实时摘要的机器（较早的版本）不在其中。</p>
    </section>
    {later}
  </div>;
}
