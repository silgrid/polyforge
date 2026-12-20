import { useEffect, useRef, useState } from 'react';
import { errorText, type LaneClient, type LaneCopySummary, type LaneEntry, type LaneRead, type LaneVersionContentView, type LaneVersionView } from '@polyforge/contract';
import { diffContent, laneBody, latestVersionRows, runText, versionText, type ContentDiff } from '@polyforge/ui';
import { Button, Dialog, ErrorDetail, SafeSessionMarkdown } from '@polyforge/ui/kit/components';
import type { WorkflowEditorPlace } from './workflow-editor.tsx';

type ContentState = { loading?: true; content?: LaneVersionContentView; error?: string };
type VersionsState = { loading: boolean; rows: LaneVersionView[]; error?: string };
const briefFiles = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([path]) => path !== 'LANE.md'));
const contentDiff = (content: LaneVersionContentView | LaneRead): ContentDiff => ({
  name: content.header.lane, summary: content.header.summary, header: content.header,
  body: laneBody(content.files), files: briefFiles(content.files),
});
const hashText = (hash: string) => hash.replace(/^sha256:/, '').slice(0, 12);

/** A lane's saved versions: read one, compare it with the installed content, or start an edit copy from it. */
export function WorkflowHistory({ client, entry, current, copies, copiesLoading, copiesUnknown, readOnly, onEditCopy }: {
  client: LaneClient; entry: LaneEntry; current?: LaneRead; copies: readonly LaneCopySummary[]; copiesLoading: boolean; copiesUnknown: boolean;
  readOnly: boolean; onEditCopy: (place: WorkflowEditorPlace) => void;
}) {
  const [tick, setTick] = useState(0);
  const [versions, setVersions] = useState<VersionsState>({ loading: true, rows: [] });
  const [selected, setSelected] = useState<{ label: string; mode: 'view' | 'diff' }>();
  const [loaded, setLoaded] = useState<Record<string, ContentState>>({});
  const [confirming, setConfirming] = useState<LaneVersionView>();
  const [starting, setStarting] = useState('');
  const [actionError, setActionError] = useState('');
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  useEffect(() => {
    let active = true;
    setVersions(previous => ({ ...previous, loading: true, error: undefined }));
    (async () => {
      try {
        const rows = await client.versions(entry.name);
        if (!Array.isArray(rows)) throw new Error('主机返回了无法识别的版本列表。');
        if (active) setVersions({ loading: false, rows });
      } catch (error) {
        if (active) setVersions(previous => ({ ...previous, loading: false, error: errorText(error) }));
      }
    })();
    return () => { active = false; };
  }, [client, entry.name, tick]);
  useEffect(() => { setSelected(undefined); setLoaded({}); setActionError(''); setConfirming(undefined); }, [client, entry.name]);

  const rows = latestVersionRows(versions.rows);

  async function loadVersion(label: string, force = false) {
    if (!force && (loaded[label]?.content || loaded[label]?.loading)) return;
    setLoaded(previous => ({ ...previous, [label]: { loading: true } }));
    try {
      const content = await client.versionContent(entry.name, label);
      if (!content || typeof content !== 'object' || !content.files || !content.header) throw new Error('主机返回了无法识别的版本内容。');
      if (alive.current) setLoaded(previous => ({ ...previous, [label]: { content } }));
    } catch (error) {
      if (alive.current) setLoaded(previous => ({ ...previous, [label]: { error: errorText(error) } }));
    }
  }
  function choose(version: LaneVersionView, mode: 'view' | 'diff') {
    setActionError('');
    setSelected({ label: version.label, mode });
    void loadVersion(version.label);
  }

  const copy = entry.id ? copies.find(item => item.id === entry.id) : undefined;
  const unsaved = entry.pending === true || copiesUnknown || (!!copy && (copy.hash === undefined || copy.hash !== copy.baseHash || (copy.errors?.length ?? 0) > 0));
  async function startFrom(version: LaneVersionView) {
    if (starting) return;
    setStarting(version.label); setActionError('');
    try {
      const opened = await client.startFromVersion(entry.name, version.label);
      if (alive.current) onEditCopy({ copyId: opened.id, title: opened.name ?? opened.lastSavedName ?? entry.name, harness: 'pi' });
    } catch (error) {
      if (alive.current) setActionError(`无法以此版本开始编辑：${errorText(error)}`);
    } finally { if (alive.current) setStarting(''); }
  }
  function askStartFrom(version: LaneVersionView) {
    if (unsaved) { setConfirming(version); setActionError(''); return; }
    void startFrom(version);
  }

  const state = selected ? loaded[selected.label] : undefined;
  const versionContent = state?.content;
  const currentDiff = current ? contentDiff(current) : undefined;
  const lines = selected?.mode === 'diff' && versionContent && currentDiff ? diffContent(contentDiff(versionContent), currentDiff) : undefined;
  const briefs = versionContent ? Object.entries(versionContent.files).filter(([path]) => path !== 'LANE.md') : [];

  return <section className="wf-history" aria-label="历史版本">
    <h2>历史版本</h2>
    {versions.error ? <div className="wf-detail-error">
      <ErrorDetail>{`历史版本读取失败：${versions.error}`}</ErrorDetail>
      <div className="wf-detail-actions"><Button size="small" onClick={() => setTick(value => value + 1)}>重试</Button></div>
    </div> : versions.loading && !rows.length ? <p className="wf-muted" role="status">正在读取历史版本…</p>
      : !rows.length ? <p className="wf-muted">还没有历史版本：保存有内容的变更后会在这里列出。</p>
        : <ol className="wf-versions">{rows.map(version => <li key={version.label} className="wf-version-row" data-version={version.label}>
          <div className="wf-version-main">
            <strong title={version.hash}>{versionText(version.label)}</strong>
            {version.current && <span className="wf-pill wf-local-pill">当前版本</span>}
            <span className="wf-item-meta">{version.savedAt.slice(0, 10)} · <code>{hashText(version.hash)}</code></span>
          </div>
          <div className="wf-version-actions">
            <Button size="small" onClick={() => choose(version, 'view')}>查看内容</Button>
            <Button size="small" disabled={!current} title={!current ? '当前版本内容尚未读取' : undefined} onClick={() => choose(version, 'diff')}>与当前对比</Button>
            {!readOnly && <Button size="small" busy={starting === version.label} disabled={!!starting || copiesLoading}
              title={copiesLoading ? '正在核对未保存的改动…' : undefined}
              onClick={() => askStartFrom(version)}>以此版本开始编辑</Button>}
          </div>
        </li>)}</ol>}
    {actionError && <p className="wf-error" role="alert">{actionError}</p>}
    {selected && state?.loading && <p className="wf-muted" role="status">正在读取版本 {versionText(selected.label)}…</p>}
    {selected && state?.error && <div className="wf-detail-error">
      <ErrorDetail>{`版本 ${versionText(selected.label)} 读取失败：${state.error}`}</ErrorDetail>
      <div className="wf-detail-actions"><Button size="small" onClick={() => void loadVersion(selected.label, true)}>重试</Button></div>
    </div>}
    {selected?.mode === 'view' && versionContent && <section className="wf-version-content" aria-label="版本内容">
      <h3>版本 {versionText(versionContent.label)} 内容 <small className="wf-muted">{versionContent.savedAt.slice(0, 10)}</small></h3>
      <p className="wf-summary">{versionContent.header.summary}</p>
      {versionContent.header.steps.length > 0 && <ol className="wf-version-steps">{versionContent.header.steps.map(step =>
        <li key={step.id}><code>{step.id}</code> · {runText[step.run]}{step.budget ? ` · ${step.budget}` : ''}{step.back?.length ? ` · 返工到 ${step.back.join('、')}` : ''}</li>)}</ol>}
      <div className="wf-markdown"><SafeSessionMarkdown text={laneBody(versionContent.files)}/></div>
      {briefs.map(([path, text]) => <details key={path} className="wf-brief">
        <summary><code>{path}</code></summary>
        <div className="wf-markdown"><SafeSessionMarkdown text={text}/></div>
      </details>)}
    </section>}
    {selected?.mode === 'diff' && lines && <section className="wf-version-diff" aria-label="与当前对比">
      <h3>版本 {versionText(selected.label)} 与当前对比</h3>
      <ul className="wf-diff">{lines.map((line, index) => <li key={index}>{line}</li>)}</ul>
    </section>}
    {confirming && <Dialog size="small" onClose={() => setConfirming(undefined)} title={`从版本 ${versionText(confirming.label)} 开始编辑？`} footer={<>
      <Button onClick={() => setConfirming(undefined)} disabled={!!starting}>取消</Button>
      <Button kind="primary" busy={starting === confirming.label} onClick={() => { const version = confirming; setConfirming(undefined); void startFrom(version); }}>覆盖并开始编辑</Button>
    </>}>
      <p>当前有未保存的编辑副本改动；以此版本开始编辑会覆盖副本里尚未保存的改动。</p>
    </Dialog>}
  </section>;
}
