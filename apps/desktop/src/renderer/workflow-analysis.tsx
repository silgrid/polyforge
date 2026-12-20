import { useEffect, useState } from 'react';
import { errorText, type LaneClient } from '@polyforge/contract';
import { versionKeyLabel, type VersionRecord } from '@polyforge/ui';
import { connectionLost, formatDuration } from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail, Field } from '@polyforge/ui/kit/components';
import { listAnalyses, readAnalysis, startAnalysis } from './lane-analysis-client.ts';
import type { AnalysisPlace, LaneAnalysis, StatsBlock, Suggestion } from './lane-analysis-client.ts';

/** How often a running analysis is read again. */
const pollMs = 2000;
const windows = [30, 90, 180] as const;
type Choices = { days: number; version: string; allProjects: boolean };
const defaults: Choices = { days: 90, version: '', allProjects: false };

/** The choices an analysis ran with: its window as the nearest offered one. */
function choicesOf(analysis: LaneAnalysis | undefined): Choices {
  if (!analysis) return defaults;
  const span = (Date.parse(analysis.until) - Date.parse(analysis.since)) / 86_400_000;
  const days = Number.isFinite(span) ? windows.reduce((best, value) => Math.abs(value - span) < Math.abs(best - span) ? value : best) : defaults.days;
  return { days, version: analysis.version ?? '', allProjects: analysis.all_projects === true };
}

const rate = (value: number | null) => value === null ? '—' : `${Math.round(value * 100)}%`;
const duration = (seconds: number | null) => seconds === null ? '—' : formatDuration(seconds * 1000, true);
const placeLabel = (place: AnalysisPlace, several: boolean) => several ? `${place.profile} · ${place.project}` : place.project;

function Stats({ block }: { block: StatsBlock }) {
  const failing = block.step_failures.slice(0, 3);
  const slow = [...block.durations].sort((a, b) => (b.median_s ?? 0) - (a.median_s ?? 0)).slice(0, 3);
  return <div className="wf-table-wrap" role="region" aria-label="运行统计" tabIndex={0}>
    <table className="wf-steps wf-analysis-stats"><tbody>
      <tr><th scope="row">工单</th><td>{block.tickets} 张：完成 {block.final.done}、搁置 {block.final.parked}、失败 {block.final.failed}</td></tr>
      <tr><th scope="row">首轮审查通过率</th><td>{rate(block.first_pass.rate)}（通过 {block.first_pass.yes}、未通过 {block.first_pass.no}、无审查 {block.first_pass.unknown}）</td></tr>
      <tr><th scope="row">返工轮数</th><td>0 轮 {block.rework['0']}、1 轮 {block.rework['1']}、2 轮 {block.rework['2']}、3 轮及以上 {block.rework['3+']}
        {block.rework.exhausted ? `；返工次数用完 ${block.rework.exhausted}` : ''}</td></tr>
      <tr><th scope="row">搁置 · 失败过</th><td>{block.parked.tickets} · {block.failed.tickets}</td></tr>
      <tr><th scope="row">最常失败的步骤</th><td>{failing.length ? failing.map(row => `${String(row.step)} ${row.count} 次`).join('、') : '—'}</td></tr>
      <tr><th scope="row">耗时最长的步骤（中位 / p90）</th><td>{slow.length ? slow.map(row => `${row.step} ${duration(row.median_s)} / ${duration(row.p90_s)}`).join('、') : '—'}</td></tr>
      <tr><th scope="row">token（输出）</th><td>{block.tokens.total.output.toLocaleString()}（{block.tokens.tickets_known} 张工单有记录）</td></tr>
    </tbody></table>
  </div>;
}

function Versions({ analysis, labelOf }: { analysis: LaneAnalysis; labelOf: (key: string) => string }) {
  const { versions, by_version } = analysis.stats;
  if (versions.length < 2) return null;
  return <section className="wf-publish-section" aria-label="版本对比">
    <h3>版本对比</h3>
    <div className="wf-table-wrap"><table className="wf-steps">
      <thead><tr><th scope="col">版本</th><th scope="col">工单</th><th scope="col">首轮通过率</th><th scope="col">返工过</th><th scope="col">搁置 · 失败过</th></tr></thead>
      <tbody>{versions.map(version => {
        const block = by_version[version]!;
        return <tr key={version} data-version={version}><th scope="row" title={version}><code>{labelOf(version)}</code></th><td>{block.tickets}</td><td>{rate(block.first_pass.rate)}</td>
          <td>{block.tickets - block.rework['0']}</td><td>{block.parked.tickets} · {block.failed.tickets}</td></tr>;
      })}</tbody>
    </table></div>
  </section>;
}

/** The verdict as one sentence; undefined while suggestions are to be shown. */
function verdictText(analysis: LaneAnalysis): string | undefined {
  if (analysis.verdict === 'insufficient') return `样本不足（${analysis.stats.overall.tickets} 张工单），没有改进意见。`;
  if (analysis.verdict === 'none') return '没有改进意见：这段时间里没有发现反复出现的问题。';
  if (analysis.state === 'done' && !analysis.suggestions.length) return '没有改进意见：模型没有给出有证据的意见。';
}

/**
 * 分析: a lane's runs over a window, as the station counted them from the AIHub's run summaries (every host's tickets),
 * the findings, and the model's suggestions that stand on a finding — each with the finding's evidence. The latest
 * analysis of the lane opens with the dialog, the choices set as it ran; 开始分析 runs a new one. 改进 hands the chosen suggestions on (none on a
 * phone, which only reads).
 */
export function LaneAnalysisDialog({ lane, places, readOnly, client, onClose, onImprove }: {
  lane: string; places: readonly AnalysisPlace[]; readOnly: boolean; client?: LaneClient; onClose: () => void;
  onImprove?: (place: AnalysisPlace, suggestions: Suggestion[]) => void;
}) {
  const [at, setAt] = useState(0);
  const place = places[at]!;
  const [days, setDays] = useState(defaults.days);
  const [version, setVersion] = useState(defaults.version);
  const [allProjects, setAllProjects] = useState(defaults.allProjects);
  const [analysis, setAnalysis] = useState<LaneAnalysis>();
  const [state, setState] = useState<{ reading?: true; sending?: true; error?: string }>({ reading: true });
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [versions, setVersions] = useState<readonly VersionRecord[]>([]);

  // Version keys are content hashes; the lane's version list turns them into version numbers, and an unknown hash keeps its short form.
  useEffect(() => {
    let active = true;
    if (!client) { setVersions([]); return; }
    client.versions(lane).then(rows => { if (active) setVersions(Array.isArray(rows) ? rows : []); }, () => { if (active) setVersions([]); });
    return () => { active = false; };
  }, [client, lane]);
  const labelOf = (key: string) => versionKeyLabel(key, versions);

  function choose(choices: Choices) {
    setDays(choices.days);
    setVersion(choices.version);
    setAllProjects(choices.allProjects);
  }

  // The lane's latest analysis on this AIHub and project, if there is one; the choices start as it ran.
  useEffect(() => {
    const controller = new AbortController();
    setAnalysis(undefined);
    choose(defaults);
    setState({ reading: true });
    listAnalyses(place, lane, controller.signal)
      .then(rows => rows.length ? readAnalysis(place, rows[0]!.id, controller.signal) : undefined)
      .then(value => { if (!controller.signal.aborted) { setAnalysis(value); choose(choicesOf(value)); setState({}); } },
        error => { if (!controller.signal.aborted && !connectionLost(error)) setState({ error: errorText(error) }); });
    return () => controller.abort();
  }, [place.workspace, place.profile, place.project, lane]); // eslint-disable-line react-hooks/exhaustive-deps

  // A running analysis is read again until its task has ended.
  useEffect(() => {
    if (analysis?.state !== 'running') return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      readAnalysis(place, analysis.id, controller.signal).then(value => { if (!controller.signal.aborted) setAnalysis(value); },
        error => { if (!controller.signal.aborted && !connectionLost(error)) setState({ error: errorText(error) }); });
    }, pollMs);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [analysis]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { setChosen(new Set(analysis?.suggestions.map((_, i) => String(i)))); }, [analysis?.id, analysis?.state]);

  async function start() {
    setState({ sending: true });
    try {
      const since = new Date(Date.now() - days * 86_400_000).toISOString();
      setAnalysis(await startAnalysis(place, { lane, since, ...version ? { version } : {}, ...allProjects ? { allProjects: true } : {} }));
      setState({});
    } catch (error) {
      setState({ error: `没有开始分析：${errorText(error)}` });
    }
  }

  const block = analysis && (analysis.version ? analysis.stats.by_version[analysis.version] : analysis.stats.overall);
  const picked = analysis?.suggestions.filter((_, i) => chosen.has(String(i))) ?? [];
  const verdict = analysis && analysis.state !== 'running' && analysis.state !== 'failed' ? verdictText(analysis) : undefined;
  const listed = analysis?.stats.versions ?? [];
  // The version chosen stays offered when the analysis read lists no runs of it.
  const versionKeys = version && !listed.includes(version) ? [...listed, version] : listed;
  return <Dialog title={`分析 ${lane}`} size="large" className="wf-analysis" onClose={onClose} footer={<>
    <Button onClick={onClose}>关闭</Button>
    {onImprove && !readOnly && analysis?.state === 'done' && analysis.suggestions.length > 0 &&
      <Button kind="primary" disabled={!picked.length} onClick={() => onImprove(place, picked)}>改进（{picked.length} 条）</Button>}
  </>}>
    <p className="wf-muted">统计这条工作流在所选时间里跑过的工单（所有主机的都算），先由程序算出发现，再请模型只就有证据的发现给改进意见。</p>
    <div className="wf-analysis-controls">
      {places.length > 1 && <Field label="项目"><select aria-label="项目" value={at} onChange={event => setAt(Number(event.target.value))}>
        {places.map((row, i) => <option key={`${row.profile}:${row.project}`} value={i}>{placeLabel(row, new Set(places.map(item => item.profile)).size > 1)}</option>)}</select></Field>}
      {!readOnly && <>
      <Field label="时间"><select aria-label="时间" value={days} onChange={event => setDays(Number(event.target.value))}>
        {windows.map(value => <option key={value} value={value}>最近 {value} 天</option>)}</select></Field>
      <Field label="版本"><select aria-label="版本" value={version} onChange={event => setVersion(event.target.value)}>
        <option value="">全部版本</option>{versionKeys.map(value => <option key={value} value={value}>{labelOf(value)}</option>)}</select></Field>
      <label className="wf-review-all"><input type="checkbox" checked={allProjects} onChange={event => setAllProjects(event.target.checked)} />
        包括这个 AIHub 上我能读的所有项目</label>
      <Button kind={analysis ? 'secondary' : 'primary'} disabled={Boolean(state.sending || state.reading) || analysis?.state === 'running'}
        onClick={() => void start()}>{state.sending ? '正在开始…' : analysis ? '重新分析' : '开始分析'}</Button>
      </>}
    </div>
    {state.error && <ErrorDetail>{state.error}</ErrorDetail>}
    {state.reading ? <p className="wf-muted" role="status">正在读取最近的分析…</p>
      : !analysis ? <p className="wf-muted" role="status">这条工作流还没有分析过。</p> : <>
        <p className="wf-muted" data-analysis={analysis.id}>{analysis.version ? `版本 ${labelOf(analysis.version)} · ` : ''}{analysis.since.slice(0, 10)} 至 {analysis.until.slice(0, 10)}
          {analysis.all_projects ? ' · 所有可读项目' : ` · 项目 ${analysis.project}`} · 读了 {analysis.rows} 份运行摘要{analysis.truncated ? '（超出上限，只读了最近的）' : ''}</p>
        {analysis.state === 'running' && <p className="wf-muted" role="status">模型正在根据统计和失败案例写改进意见…</p>}
        {analysis.state === 'failed' && <ErrorDetail>{`分析失败：${analysis.error}`}</ErrorDetail>}
        {verdict && <p role="status" className="wf-analysis-verdict">{verdict}</p>}
        {block && <section className="wf-publish-section" aria-label="统计"><h3>统计</h3><Stats block={block} /></section>}
        <Versions analysis={analysis} labelOf={labelOf} />
        {analysis.findings.length > 0 && <section className="wf-publish-section" aria-label="发现">
          <h3>发现（{analysis.findings.length}）</h3>
          <ul className="wf-analysis-findings">{analysis.findings.map(item => <li key={item.id} data-finding={item.id}>
            <strong>{item.id}</strong> {item.text}{item.tickets.length ? <small>工单：{item.tickets.join('、')}</small> : null}</li>)}</ul>
        </section>}
        {analysis.suggestions.length > 0 && <section className="wf-publish-section" aria-label="改进意见">
          <h3>改进意见（{analysis.suggestions.length}）</h3>
          <ul className="wf-analysis-suggestions">{analysis.suggestions.map((item, i) => <li key={i} data-suggestion={item.finding}>
            <label>{!readOnly && <input type="checkbox" checked={chosen.has(String(i))} onChange={event => setChosen(current => {
              const next = new Set(current);
              if (event.target.checked) next.add(String(i)); else next.delete(String(i));
              return next;
            })} />}<strong>{item.problem}</strong></label>
            <p>建议：{item.change}</p>
            <small>证据：{item.evidence.tickets.join('、') || '见统计'}，共 {item.evidence.count} 次（{item.finding}）· 预期改善：{item.metric}{item.expected ? `，${item.expected}` : ''}</small>
          </li>)}</ul>
          {analysis.dropped > 0 && <p className="wf-muted">另有 {analysis.dropped} 条意见没有对应的发现，已略去。</p>}
        </section>}
      </>}
  </Dialog>;
}
