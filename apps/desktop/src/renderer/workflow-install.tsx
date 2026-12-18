import { useEffect, useRef, useState } from 'react';
import { errorText, type LaneClient, type LaneEntry, type LaneSeedEntry, type LaneVersion } from '@polyforge/contract';
import { Button, Dialog, ErrorDetail } from '@polyforge/ui/kit/components';
import { versionText } from './workflow-detail.tsx';
type CatalogDetail = { name: string; version: number; summary: string; steps: readonly { id: string; run: string; budget?: string; back?: readonly string[] }[] };
const runText: Record<string, string> = { session: '会话', 'tool:sync': '工具 · 同步', 'tool:publish': '工具 · 发布', 'tool:merge': '工具 · 合入' };
/** Local built-in seeds and, on request, the AIHub catalog; nothing is overwritten and half-success is not shown as done. */
export function WorkflowInstallDialog({ client, project, installed, onInstalled, onRefresh, onClose }: {
  client: LaneClient; project: string; installed: readonly Pick<LaneEntry, 'name' | 'source' | 'builtin' | 'versionLabel'>[];
  onInstalled: (name: string) => void; onRefresh?: () => void; onClose: () => void;
}) {
  const alive = useRef(true); useEffect(() => () => { alive.current = false; }, []);
  const [tick, setTick] = useState(0); const [seeds, setSeeds] = useState<LaneSeedEntry[]>([]);
  const [seedsLoading, setSeedsLoading] = useState(true); const [seedsError, setSeedsError] = useState('');
  const [busy, setBusy] = useState(''); const [seedError, setSeedError] = useState('');
  const [catalogRequested, setCatalogRequested] = useState(false); const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalog, setCatalog] = useState<LaneVersion[]>(); const [catalogError, setCatalogError] = useState('');
  const [details, setDetails] = useState<Record<string, { loading?: boolean; detail?: CatalogDetail; error?: string }>>({});
  useEffect(() => {
    let active = true; setSeedsLoading(true); setSeedsError('');
    client.seeds().then(rows => {
      if (!active) return; setSeeds(Array.isArray(rows) ? rows : []); setSeedsLoading(false);
    }, error => {
      if (!active) return; setSeedsError(errorText(error)); setSeedsLoading(false);
    }); return () => { active = false; };
  }, [client, tick]);
  async function installSeed(seed: LaneSeedEntry) {
    if (busy) return;
    const expected = seed.status === 'available'
      ? { seedHash: seed.hash, expect: 'absent' as const }
      : { seedHash: seed.hash, expect: 'installed' as const, ifHash: seed.installedHash };
    if (!seed.hash || (seed.status !== 'available' && !expected.ifHash)) {
      setSeedError(`${seed.name}：缺少种子或已安装内容标识，请刷新后重试`); setTick(value => value + 1); onRefresh?.(); return;
    }
    setBusy(seed.name); setSeedError('');
    try {
      const entry = await client.installBuiltin(seed.name, expected); onInstalled(entry.name);
      if (alive.current) onClose();
    } catch (error) {
      if (alive.current) { setSeedError(`${seed.name}：${errorText(error)}`); setTick(value => value + 1); }
      onRefresh?.();
    } finally { if (alive.current) setBusy(''); }
  }
  async function readCatalog() {
    if (catalogLoading) return; setCatalogRequested(true); setCatalogLoading(true); setCatalogError('');
    if (!project) {
      if (alive.current) { setCatalogLoading(false); setCatalogError('当前工作空间未绑定 AIHub · 项目，无法从 AIHub 安装。'); }
      return;
    }
    try {
      const rows = await client.catalog(); if (alive.current) { setCatalog(Array.isArray(rows) ? rows : []); setCatalogLoading(false); }
    } catch (error) {
      if (alive.current) { setCatalogLoading(false); setCatalogError(errorText(error)); }
    }
  }
  async function loadDetail(lane: LaneVersion) {
    const key = `${lane.name}@${lane.version}`;
    const catalogRead = (client as unknown as { catalogRead?: (name: string, version: number) => Promise<CatalogDetail> }).catalogRead;
    if (!catalogRead) { setDetails(current => ({ ...current, [key]: { error: '当前主机不支持读取工作流详情' } })); return; }
    setDetails(current => ({ ...current, [key]: { loading: true } }));
    try { const detail = await catalogRead(lane.name, lane.version); if (alive.current) setDetails(current => ({ ...current, [key]: { detail } })); }
    catch (error) { if (alive.current) setDetails(current => ({ ...current, [key]: { error: errorText(error) } })); }
  }
  async function installCatalog(lane: LaneVersion) {
    const key = `${lane.name}@${lane.version}`; if (busy) return;
    setBusy(key); setCatalogError(''); try {
      await client.install(lane.name, lane.version); onInstalled(lane.name);
      if (alive.current) onClose();
    } catch (error) {
      if (!alive.current) return; const text = errorText(error);
      setCatalogError(/project registration failed|项目登记|登记失败/i.test(text)
        ? `本地已安装 ${lane.name}@${lane.version}，但项目登记失败：${text}；可重试登记。` : text);
      onRefresh?.();
    } finally { if (alive.current) setBusy(''); }
  }
  return <Dialog title="安装工作流" size="large" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
    <section className="wf-install-section" aria-label="本地内置工作流">
      <h3>本地内置工作流</h3>
      <p className="wf-muted">安装、更新或重装当前主机包里的内置工作流；不会覆盖同名自定义工作流。</p>
      {seedError && <p className="wf-error" role="alert">{seedError}</p>}
      {seedsLoading ? <p className="wf-muted" role="status">正在读取内置工作流…</p>
        : seedsError ? <div role="alert"><ErrorDetail>{seedsError}</ErrorDetail>
          <Button size="small" onClick={() => setTick(value => value + 1)}>重试</Button></div>
        : !seeds.length ? <p className="wf-muted">当前主机包没有内置工作流种子。</p>
        : seeds.map(seed => <div key={seed.name} className="wf-install-row" data-seed={seed.name}>
          <div>
            <strong>{seed.name}</strong> <span className="wf-pill">{versionText(seed.versionLabel)}</span>
            {seed.summary && <p className="wf-muted">{seed.summary}</p>}
            {seed.status === 'installed' && <small className="wf-muted">已安装（内容相同）</small>}
            {seed.status === 'update' && <small className="wf-muted">已安装旧内容，可明确更新</small>}
            {seed.status === 'conflict' && <small className="wf-error">同名冲突：已有同名自定义工作流，种子未激活，不会覆盖。</small>}
            {seed.error && <small className="wf-error" role="alert">{seed.error}</small>}
          </div>
          {seed.status === 'available' && <Button disabled={!!busy} busy={busy === seed.name} onClick={() => void installSeed(seed)}>安装</Button>}
          {seed.status === 'update' && <Button disabled={!!busy} busy={busy === seed.name} onClick={() => void installSeed(seed)}>更新到 {versionText(seed.versionLabel)}</Button>}
          {seed.status === 'installed' && <Button disabled={!!busy} busy={busy === seed.name} onClick={() => void installSeed(seed)}>重装</Button>}
          {seed.status === 'conflict' && <span className="wf-muted">不可覆盖</span>}
        </div>)}
    </section>
    <section className="wf-install-section" aria-label="从 AIHub 安装">
      <h3>AIHub</h3>
      {!catalogRequested && <Button onClick={() => void readCatalog()}>从 AIHub 安装…</Button>}
      {catalogRequested && <>
        {catalogLoading && <p className="wf-muted" role="status">正在读取 AIHub 工作流列表…</p>}
        {catalogError && <div className="wf-install-error" role="alert">
          <p className="wf-error">{catalogError}</p>
          <Button size="small" onClick={() => void readCatalog()}>重试</Button>
        </div>}
        {catalog && !catalog.length && <p className="wf-muted">AIHub 暂无其他可安装的工作流。</p>}
        {catalog?.map(lane => {
          const local = installed.find(entry => entry.name === lane.name), key = `${lane.name}@${lane.version}`, info = details[key];
          const retry = !!local && local.source === 'workspace' && !local.builtin && local.versionLabel === String(lane.version);
          return <div key={key} className="wf-install-row" data-catalog={key}>
            <div><strong>{lane.name}</strong> <span className="wf-pill">{versionText(String(lane.version))}</span>
              {retry && <small className="wf-muted">本地已有同版本，可重试项目登记。</small>}
              {local && !retry && <small className="wf-error">该名称已存在本地工作流，不提供覆盖。</small>}
              {info?.loading && <p className="wf-muted" role="status">正在读取 {key} 详情…</p>}
              {info?.error && <div className="wf-install-error" role="alert"><p className="wf-error">读取详情失败：{info.error}</p>
                <Button size="small" onClick={() => void loadDetail(lane)}>重试</Button></div>}
              {info?.detail && <div><p className="wf-muted">{info.detail.summary || '（无简介）'}</p>
                <ol className="wf-muted" aria-label={`${key} 步骤`}>{info.detail.steps.map(step => <li key={step.id}><code>{step.id}</code> · {runText[step.run] ?? step.run}
                  {step.budget ? ` · ${step.budget}` : ''}{step.back?.length ? ` · 返工到 ${step.back.join('、')}` : ''}</li>)}</ol></div>}</div>
            {!info?.detail && !info?.loading && !info?.error && <Button size="small" disabled={!!busy} onClick={() => void loadDetail(lane)}>查看</Button>}
            {!local && <Button disabled={!!busy} busy={busy === key} onClick={() => void installCatalog(lane)}>安装 {lane.name} {versionText(String(lane.version))}</Button>}
            {retry && <Button disabled={!!busy} busy={busy === key} onClick={() => void installCatalog(lane)}>重试登记</Button>}
          </div>;
        })}
        {!catalogLoading && catalog && <div><Button size="small" onClick={() => void readCatalog()}>刷新 AIHub 列表</Button></div>}
      </>}
    </section>
  </Dialog>;
}
