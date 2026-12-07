import { useEffect, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { connectionLost, writeRefused } from './host-login.ts';
import { Button, Dialog, ErrorDetail, Field, toast, useClosed } from './ui/index.ts';
import { installWorkflow, readInstallPlan } from './workflow-client.ts';
import type { InstallPlan, Looser } from './workflow-client.ts';
import { DiffView } from './workflow-parts.tsx';
import { useAfterOutage } from './after-outage.ts';

/** A looser key as one line (OD-AM15): which step, which key, what value. */
export const looserText = (item: Looser) => `步骤 ${item.step}：${item.key} = ${item.value}`;

/**
 * 安装到项目 / 升级 (inv/dev31/workflow-design.md §5.2 安装, §5.3): one public version made choosable by a project's new
 * work items. The host judges the version on this host and answers the plan: what it replaces (vN → vM, the diff), its
 * review list, its access looser than the default — confirmed here before anything is written (OD-AM15) — and why it
 * cannot be installed. An upgrade re-pins the project's unclaimed work items pinned to another version (on by default;
 * at most `queued` of them, those claimed before keep theirs); the toast says how many AIHub re-pinned. ×, Esc and 取消
 * close it at any time: an install under way goes on, and a toast says how it ended.
 */
export function InstallDialog({ profile, hub, name, version, projects, workspace, onClose, onDone }: {
  profile: string; hub: string; name: string; version: number;
  /** The projects it may go to (the workspace's on that AIHub, or the one project of 设置 › 项目); a choice when several. */
  projects: readonly string[];
  workspace?: string; onClose: () => void; onDone: () => void;
}) {
  const closed = useClosed();
  const [project, setProject] = useState(projects[0] ?? '');
  const [plan, setPlan] = useState<{ key: string; value?: InstallPlan; error?: string }>();
  const [confirmed, setConfirmed] = useState(false);
  const [repin, setRepin] = useState(true);
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string }>({});
  const key = `${project}\0${version}`;
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    if (!project) return;
    const controller = new AbortController();
    setPlan({ key });
    setConfirmed(false);
    readInstallPlan({ profile, project, name, version, workspace }, controller.signal).then(value => { if (!controller.signal.aborted) setPlan({ key, value }); },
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
  const ready = Boolean(current) && !current!.blockers.length && (!current!.looser.length || confirmed) && !state.sending;

  async function install() {
    if (!current) return;
    setState({ sending: true });
    try {
      const done = await installWorkflow({ profile, project, name, version: current.version, repinUnclaimed: upgrade ? repin : true,
        confirmRelaxations: current.looser.length > 0 && confirmed });
      toast(`已${upgrade ? '升级' : '安装'} ${name} v${done.install.version} 到项目 ${project}${done.repinned.length ? `，改钉了 ${done.repinned.length} 张工单` : ''}`);
      if (!closed.current) onDone();
    } catch (error) {
      const words = writeRefused(error) ? `AIHub 拒绝安装，项目 ${project} 未改动：${error.message}` : `无法确认是否已安装，请刷新核对：${errorText(error)}`;
      if (closed.current) toast(words, { tone: 'error' });
      else setState({ error: words });
    }
  }

  const title = upgrade ? `升级 ${name}：v${from!.version} → v${current!.version}` : `安装 ${name} v${version} 到项目`;
  return <Dialog title={title} size="large" className="wf-install" onClose={onClose} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="primary" disabled={!ready || same} onClick={() => void install()}>{state.sending ? '正在安装…' : upgrade ? '升级' : '安装'}</Button>
  </>}>
    <p className="wf-muted">{hub} 的公共工作流 <code>{name}</code>：安装后，这个项目的新工单可以选它，建单时钉住 v{version}；已认领的工单不受影响。</p>
    {projects.length > 1 ? <Field label="项目"><select aria-label="项目" value={project} disabled={Boolean(state.sending)}
      onChange={event => setProject(event.target.value)}>{projects.map(item => <option key={item} value={item}>{item}</option>)}</select></Field>
      : <p>项目 <strong>{project}</strong></p>}
    {plan?.key === key && plan.error ? <ErrorDetail>{`无法预览安装：${plan.error}`}</ErrorDetail>
      : !current ? <p className="wf-muted" role="status">正在本机校验 v{version}…</p> : <>
        {same && <p className="wf-muted" role="status">项目 {project} 已安装 v{current.version}。</p>}
        {current.workflowProject && <p className="wf-muted">项目工作流：只能安装到项目 {current.workflowProject}。</p>}
        {current.latest > current.version && <p className="wf-muted">已有更新的 v{current.latest}。</p>}
        {current.blockers.map(item => <p key={item} className="wf-error" role="alert">不能安装：{item}</p>)}
        <section className="wf-publish-section" aria-label="放宽项">
          <h3>步骤权限</h3>
          {current.looser.length ? <>
            <p className="wf-error">这个版本有比默认宽松的步骤权限：</p>
            <ul>{current.looser.map(item => <li key={`${item.step}:${item.key}`}>{looserText(item)}</li>)}</ul>
            <label className="wf-review-all"><input type="checkbox" checked={confirmed} disabled={Boolean(state.sending)}
              onChange={event => setConfirmed(event.target.checked)} />我已确认这些放宽项</label>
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
          同时改钉本项目尚未认领的工单{current.queued !== null ? `（最多 ${current.queued} 张，已认领过的不改）` : '（已认领过的不改）'}</label>}
      </>}
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </Dialog>;
}
