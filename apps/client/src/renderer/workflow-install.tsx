import { useEffect, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { connectionLost, writeRefused } from './host-login.ts';
import { Button, Dialog, ErrorDetail, toast, useClosed } from './ui/index.ts';
import { installWorkflow, readInstallPlan } from './workflow-client.ts';
import type { InstallPlan, Looser } from './workflow-client.ts';
import { DiffView } from './workflow-parts.tsx';
import { useAfterOutage } from './after-outage.ts';

/** A looser key as one line (OD-AM15): which step, which key, what value. */
export const looserText = (item: Looser) => `步骤 ${item.step}：${item.key} = ${item.value}`;

/**
 * 安装 / 升级 (inv/dev31/workflow-design.md §5.2 安装, §5.3): one public version of a lane made choosable by the new work
 * items of every project of its AIHub. The host judges the version on this host and answers the plan: what it replaces
 * (vN → vM, the diff), its review list, its access looser than the default — confirmed here before anything is written
 * (OD-AM15) — and why it cannot be installed. An upgrade re-pins unclaimed work items pinned to another version (on by
 * default; at most `queued` of them in the workspace's projects, those claimed before keep theirs; a maintainer's
 * re-pin reaches only the projects it maintains); the toast says how many AIHub re-pinned. ×, Esc and 取消 close it at
 * any time: an install under way goes on, and a toast says how it ended.
 */
export function InstallDialog({ profile, hub, name, version, workspace, onClose, onDone }: {
  profile: string; hub: string; name: string; version: number; workspace?: string; onClose: () => void; onDone: () => void;
}) {
  const closed = useClosed();
  const [plan, setPlan] = useState<{ key: string; value?: InstallPlan; error?: string }>();
  const [confirmed, setConfirmed] = useState(false);
  const [repin, setRepin] = useState(true);
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string }>({});
  const key = String(version);
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    const controller = new AbortController();
    setPlan({ key });
    setConfirmed(false);
    readInstallPlan({ profile, name, version, workspace }, controller.signal).then(value => { if (!controller.signal.aborted) setPlan({ key, value }); },
      error => {
        if (controller.signal.aborted) return;
        if (connectionLost(error)) outage.lost();
        else setPlan({ key, error: errorText(error) });
      });
    return () => controller.abort();
  }, [key, outage.again]); // eslint-disable-line react-hooks/exhaustive-deps
  const current = plan?.key === key ? plan.value : undefined;
  const from = current?.from ?? null;
  const same = from !== null && from.version === current?.version;
  const upgrade = from !== null && !same;
  // Back to an older version: the same install, read as going back.
  const back = upgrade && from!.version > current!.version;
  // An official version was reviewed by the release this host runs: its looser access asks nothing more.
  const ready = Boolean(current) && !current!.blockers.length && (!current!.looser.length || confirmed || current!.official !== null) && !state.sending;

  async function install() {
    if (!current) return;
    setState({ sending: true });
    try {
      const done = await installWorkflow({ profile, name, version: current.version, repinUnclaimed: upgrade ? repin : true, workspace,
        confirmRelaxations: current.looser.length > 0 && (confirmed || current.official !== null) });
      toast(`已${back ? '换回' : upgrade ? '升级' : '安装'} ${name} v${done.install.version}，所有项目都可以选它${done.repinned.length ? `，改钉了 ${done.repinned.length} 张工单` : ''}`);
      if (!closed.current) onDone();
    } catch (error) {
      const words = writeRefused(error) ? `AIHub 拒绝安装，什么都没改：${error.message}` : `无法确认是否已安装，请刷新核对：${errorText(error)}`;
      if (closed.current) toast(words, { tone: 'error' });
      else setState({ error: words });
    }
  }

  const title = back ? `回到 ${name} v${current!.version}（当前 v${from!.version}）` : upgrade ? `升级 ${name}：v${from!.version} → v${current!.version}` : `安装 ${name} v${version}`;
  return <Dialog title={title} size="large" className="wf-install" onClose={onClose} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="primary" disabled={!ready || same} onClick={() => void install()}>{state.sending ? '正在安装…' : back ? '回到这一版' : upgrade ? '升级' : '安装'}</Button>
  </>}>
    <p className="wf-muted">{hub} 的公共工作流 <code>{name}</code>：安装后，这个 AIHub 上所有项目的新工单都可以选它，建单时钉住 v{version}；已认领的工单不受影响。</p>
    {plan?.key === key && plan.error ? <ErrorDetail>{`无法预览安装：${plan.error}`}</ErrorDetail>
      : !current ? <p className="wf-muted" role="status">正在本机校验 v{version}…</p> : <>
        {same && <p className="wf-muted" role="status">已安装 v{current.version}。</p>}
        {current.latest > current.version && <p className="wf-muted">已有更新的 v{current.latest}。</p>}
        {current.blockers.map(item => <p key={item} className="wf-error" role="alert">不能安装：{item}</p>)}
        {current.official && <p className="wf-muted" role="note"><small className="wf-badge" data-tone="blue">官方</small> 这个版本随本主机的发布 {current.official.release || ''} 一起审阅过，不必逐项确认。</p>}
        <section className="wf-publish-section" aria-label="放宽项">
          <h3>步骤权限</h3>
          {current.looser.length ? <>
            <p className="wf-error">这个版本有比默认宽松的步骤权限：</p>
            <ul>{current.looser.map(item => <li key={`${item.step}:${item.key}`}>{looserText(item)}</li>)}</ul>
            {!current.official && <label className="wf-review-all"><input type="checkbox" checked={confirmed} disabled={Boolean(state.sending)}
              onChange={event => setConfirmed(event.target.checked)} />我已确认这些放宽项</label>}
          </> : <p className="wf-muted">没有比默认宽松的步骤权限。</p>}
        </section>
        <section className="wf-publish-section" aria-label="审阅清单">
          <h3>审阅清单（{current.review.length}）</h3>
          {current.review.length ? <ul className="wf-review-items">{current.review.map(item => <li key={item.kind === 'script' ? item.path : `${item.step}:${item.path}`}>
            {item.kind === 'script' ? `脚本 ${item.path}` : `高风险 ${item.path} = ${item.value}`}</li>)}</ul>
            : <p className="wf-muted">没有脚本和高风险项。</p>}
        </section>
        {!same && <section className="wf-publish-section" aria-label="改动">
          <h3>{upgrade ? `v${from!.version} → v${current.version} 的改动` : '全部文件'}</h3>
          <DiffView files={current.diff} label="安装改动" />
        </section>}
        {upgrade && <label className="wf-review-all"><input type="checkbox" checked={repin} disabled={Boolean(state.sending)}
          onChange={event => setRepin(event.target.checked)} />
          同时改钉尚未认领的工单{current.queued !== null ? `（这个工作空间的项目里最多 ${current.queued} 张，已认领过的不改）` : '（已认领过的不改）'}</label>}
      </>}
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </Dialog>;
}
