import { Fragment, useCallback, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { Agent, AgentChange, AgentText, AgentTextChange, AgentVersions, Workspace } from '@polyforge/contract';
import { dateMinute, useScopedRead } from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail, Pager, SafeSessionMarkdown, toast, useAction } from '@polyforge/ui/kit/components';
import { projectName } from '../../model/session-groups.ts';
import { readVersions } from '../agents.ts';
import { placeOf } from '../ProjectRows.tsx';

type Kind = Pick<Agent, 'builtin'>;
type Answer = Extract<AgentChange, { action: 'use' | 'keep' }>;
type Viewed = { as: 'text' | 'changes'; version?: string } | { as: 'news' };
export type Versions = ReturnType<typeof useVersions>;

const perPage = 10;
const official = 'official';
const partNames: Record<string, string> = { note: '一句说明', opening: '开场消息', prompt: '提示词' };
const signs = { add: '＋', remove: '−' };

const versionName = ({ builtin }: Kind, version?: string) => version ? `${builtin ? '本地 ' : ''}${version}` : '官方';
export const inUseText = (agent: Kind, version?: string) => `现在用的是${agent.builtin ? '' : ' '}${versionName(agent, version)}。`;
export const builtinTag = (agent: Agent) => agent.version ? `内置 · ${versionName(agent, agent.version)}` : '内置';

export function useVersions(agent: Agent, send: (input: Answer) => Promise<unknown>) {
  const [viewed, view] = useState<Viewed>();
  const choosing = useAction();
  const read = useCallback((signal: AbortSignal) => readVersions(agent.id, signal), [agent]);
  const { current, refresh } = useScopedRead(JSON.stringify([agent.id, agent.version]), true, read, errorText);

  const answer = (input: Answer, key: string, said: string) => void choosing.run(async () => {
    await send(input);
    view(undefined);
    toast(said);
  }, { key });
  const use = (version?: string) => answer({ action: 'use', id: agent.id, version }, version ?? official,
    `${inUseText(agent, version)}${version ? '' : '你改的都在「历史版本」里。'}`);
  const keep = () => answer({ action: 'keep', id: agent.id }, 'keep', '继续用你的。官方下次再更新，还会提示。');

  return { history: current?.data, unread: current?.failure, refresh, viewed, view, choosing, use, keep };
}

function UseButton({ version, primary, small, children, versions: { choosing, use } }: {
  version?: string; primary?: boolean; small?: boolean; children: string; versions: Versions;
}) {
  return <Button kind={primary ? 'primary' : 'secondary'} size={small ? 'small' : undefined} disabled={choosing.busy}
    busy={choosing.isBusy(version ?? official)} onClick={() => use(version)}>{children}</Button>;
}

function KeepButton({ small, versions: { choosing, keep } }: { small?: boolean; versions: Versions }) {
  return <Button size={small ? 'small' : undefined} disabled={choosing.busy} busy={choosing.isBusy('keep')} onClick={keep}>继续用我的</Button>;
}

export function OfficialUpdate({ versions }: { versions: Versions }) {
  const { history, view } = versions;
  return <section className="agents-notice" aria-label="官方有更新">
    <span role="status">官方有更新，你改的没有动。</span>
    <div>
      <Button kind="plain" size="small" disabled={!history?.news} onClick={() => view({ as: 'news' })}>看改了什么</Button>
      <UseButton small versions={versions}>改用官方</UseButton>
      <KeepButton small versions={versions} />
    </div>
  </section>;
}

export function AgentHistory({ agent, versions }: { agent: Agent; versions: Versions }) {
  const [page, setPage] = useState(0);
  const { history, unread, refresh } = versions;
  const rows = history ? rowsOf(history) : [];
  const shown = rows.slice(page * perPage, (page + 1) * perPage);
  return <section className="agents-card agents-history" aria-label="历史版本">
    <header><h2>历史版本</h2></header>
    {unread && <div className="agents-error"><ErrorDetail className="desktop-form-error">{unread}</ErrorDetail><Button size="small" onClick={refresh}>重试</Button></div>}
    {!history && !unread && <p className="agents-empty" role="status">正在读取…</p>}
    <ol>{shown.map(({ version, saved }) => <VersionRow key={version ?? official} agent={agent} version={version} saved={saved} versions={versions} />)}</ol>
    {rows.length > perPage && <Pager page={page} shown={shown.length} perPage={perPage} total={String(rows.length)}
      more={(page + 1) * perPage < rows.length} onTurn={setPage} />}
    {rows.length > 1 && <p className="agents-note">{agent.onDuty ? '值守的会话下次换新时才用当前版本。' : '以后新开的会话用当前版本，开着的不变。'}</p>}
  </section>;
}

function rowsOf({ official, versions }: AgentVersions): { version?: string; saved: string }[] {
  const local = versions.map(({ version, at }) => ({ version, saved: `${at.slice(-5)} 保存` })).reverse();
  return official ? [{ saved: `${dateMinute(official.at)} 随主机更新` }, ...local] : local;
}

function VersionRow({ agent, version, saved, versions }: { agent: Agent; version?: string; saved: string; versions: Versions }) {
  const name = versionName(agent, version), used = version === agent.version;
  const compared = agent.builtin ? version !== undefined : !used;
  return <li aria-label={name}>
    <span className="agents-row-name"><strong>{name}</strong>{used && <span className="pf-tag" data-tone="blue">当前版本</span>}<small>{saved}</small></span>
    <div>
      <Button kind="plain" size="small" onClick={() => versions.view({ as: 'text', version })}>查看内容</Button>
      {compared && <Button kind="plain" size="small" onClick={() => versions.view({ as: 'changes', version })}>{agent.builtin ? '和官方对照' : '与当前对比'}</Button>}
      {!used && <UseButton small version={version} versions={versions}>用这个版本</UseButton>}
    </div>
  </li>;
}

export function VersionDialog({ agent, versions, workspaces }: { agent: Agent; versions: Versions; workspaces: Workspace[] }) {
  const { history, viewed } = versions;
  if (!viewed || !history) return null;
  if (viewed.as === 'news') return history.news && <NewsDialog agent={agent} news={history.news} history={history} versions={versions} workspaces={workspaces} />;
  return <OneVersionDialog agent={agent} as={viewed.as} version={viewed.version} history={history} versions={versions} workspaces={workspaces} />;
}

type DialogParts = { agent: Agent; history: AgentVersions; versions: Versions; workspaces: Workspace[] };

function NewsDialog({ agent, news, history, versions, workspaces }: DialogParts & { news: AgentTextChange[] }) {
  const [mine, setMine] = useState(false);
  const own = history.versions.find(({ version }) => version === agent.version);
  return <Dialog size="large" title={`「${agent.name}」官方有更新`} onClose={() => versions.view(undefined)}
    footer={<><KeepButton versions={versions} /><UseButton primary versions={versions}>改用官方</UseButton></>}>
    <div className="pf-inline-segments agents-changes-side" role="group" aria-label="看哪份差别">
      <button type="button" aria-pressed={!mine} onClick={() => setMine(false)}>官方改了什么</button>
      <button type="button" aria-pressed={mine} onClick={() => setMine(true)}>和我的对照</button>
    </div>
    {mine ? <Changes before="现在的官方" after={versionName(agent, agent.version)} changes={own?.changes ?? []} workspaces={workspaces} />
      : <Changes before="以前的官方" after="现在的官方" changes={news} workspaces={workspaces} />}
    <ChoiceError versions={versions} />
  </Dialog>;
}

function OneVersionDialog({ agent, as, version, history, versions, workspaces }: DialogParts & { as: 'text' | 'changes'; version?: string }) {
  const name = versionName(agent, version), close = () => versions.view(undefined);
  const row = history.versions.find(row => row.version === version);
  const { text } = row ?? history.official!;
  const [before, after] = agent.builtin ? ['官方', name] : [name, `当前版本 ${agent.version}`];
  const title = as === 'text' ? `${agent.name} · ${name}` : `${name} ${agent.builtin ? '和官方对照' : '与当前对比'}`;
  return <Dialog size="large" title={title} onClose={close}
    footer={<><Button onClick={close}>关闭</Button>{version !== agent.version && <UseButton primary version={version} versions={versions}>用这个版本</UseButton>}</>}>
    {as === 'text' ? <WholeText text={text} workspaces={workspaces} />
      : <Changes before={before!} after={after!} changes={row!.changes} workspaces={workspaces} />}
    <ChoiceError versions={versions} />
  </Dialog>;
}

export const ChoiceError = ({ versions: { choosing } }: { versions: Versions }) =>
  choosing.error && <ErrorDetail className="desktop-form-error" detail={choosing.detail}>{choosing.error}</ErrorDetail>;

function PartTitle({ part, workspaces }: { part: string; workspaces: Workspace[] }) {
  return <h3>{partNames[part] ?? <>{projectName(part)} 的开场消息 <small>{placeOf(workspaces, part)}</small></>}</h3>;
}

function WholeText({ text: { note, prompt, opening = '', openings }, workspaces }: { text: AgentText; workspaces: Workspace[] }) {
  const parts = Object.entries({ note, opening, ...openings, prompt }).filter(([, text]) => text);
  return <div className="agents-version-text">{parts.map(([part, text]) => <Fragment key={part}>
    <PartTitle part={part} workspaces={workspaces} />
    <SafeSessionMarkdown text={text} asWritten />
  </Fragment>)}</div>;
}

function Changes({ before, after, changes, workspaces }: { before: string; after: string; changes: AgentTextChange[]; workspaces: Workspace[] }) {
  if (!changes.length) return <p className="agents-note">两份一样。</p>;
  return <div className="session-tool-diff agents-changes">
    <p className="agents-changes-key"><span data-change="remove">− {before}</span><span data-change="add">＋ {after}</span></p>
    {changes.map(({ part, lines }) => <Fragment key={part}>
      <PartTitle part={part} workspaces={workspaces} />
      <ChangedLines lines={lines} />
    </Fragment>)}
  </div>;
}

function ChangedLines({ lines }: Pick<AgentTextChange, 'lines'>) {
  const rows = lines.filter(({ change, text }) => change || text.trim()).map((row, at) => ({ ...row, at }));
  const shown = rows.filter(({ at }) => rows.slice(Math.max(0, at - 1), at + 2).some(({ change }) => change));
  const same = rows.length - shown.length;
  return <>
    {shown.map(({ change, text, at }, index) => <Fragment key={at}>
      {index > 0 && at > shown[index - 1]!.at + 1 && <hr />}
      <p data-change={change}><b>{change && signs[change]}</b><span>{text}</span></p>
    </Fragment>)}
    {same > 0 && <small>其余 {same} 行一样。</small>}
  </>;
}
