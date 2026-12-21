import { useEffect, useRef, useState } from 'react';
import { errorText, type LaneClient, type LaneEntry, type LaneSeedEntry } from '@polyforge/contract';
import { versionText } from '@polyforge/ui';
import { Button, Dialog, ErrorDetail } from '@polyforge/ui/kit/components';

/** Builds-in seeds: install, update or reinstall without overwriting a same-name custom workflow. */
export function WorkflowInstallDialog({ client, onInstalled, onRefresh, onClose }: {
  client: LaneClient; installed?: readonly Pick<LaneEntry, 'name' | 'source' | 'builtin' | 'versionLabel'>[];
  onInstalled: (name: string) => void; onRefresh?: () => void; onClose: () => void;
}) {
  const alive = useRef(true); useEffect(() => () => { alive.current = false; }, []);
  const [tick, setTick] = useState(0); const [seeds, setSeeds] = useState<LaneSeedEntry[]>([]);
  const [seedsLoading, setSeedsLoading] = useState(true); const [seedsError, setSeedsError] = useState('');
  const [busy, setBusy] = useState(''); const [seedError, setSeedError] = useState('');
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
  </Dialog>;
}
