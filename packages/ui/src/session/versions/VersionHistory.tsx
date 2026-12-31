import { Fragment, useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { AgentTextChange, Versions } from '@polyforge/contract';
import { dateMinute, useScopedRead } from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail, Pager, SafeSessionMarkdown, toast, useAction } from '@polyforge/ui/kit/components';

type Kind = { builtin: boolean };
export type Versioned = Kind & { id: string; name: string; version?: string };
export type VersionAnswer = { action: 'use'; id: string; version?: string } | { action: 'keep'; id: string };
export type VersionParts<Text> = { list: (text: Text) => { part: string; text: string }[]; title: (part: string) => ReactNode };
type Viewed = { as: 'text' | 'changes'; version?: string } | { as: 'news' };
type VersionsView<Text = unknown> = ReturnType<typeof useVersions<Text>>;

const perPage = 10;
const official = 'official';
const signs = { add: '＋', remove: '−' };

export const versionName = ({ builtin }: Kind, version?: string) => version ? `${builtin ? '本地 ' : ''}${version}` : '官方';
export const inUseText = (kind: Kind, version?: string) => `现在用的是${kind.builtin ? '' : ' '}${versionName(kind, version)}。`;
export function savedToast(kind: Kind, saved: { overwrite?: true; version?: string; newVersion?: string }, unchanged: string) {
  if (saved.overwrite && saved.version) return `已覆盖 ${versionName(kind, saved.version)}。`;
  if (saved.newVersion) return `已保存，${inUseText(kind, saved.newVersion)}`;
  return unchanged;
}

export function useVersions<Text>(subject: Versioned, readVersions: (id: string, signal: AbortSignal) => Promise<Versions<Text>>,
  send: (input: VersionAnswer) => Promise<unknown>) {
  const [viewed, view] = useState<Viewed>();
  const choosing = useAction();
  const read = useCallback((signal: AbortSignal) => readVersions(subject.id, signal), [subject]);
  const { current, refresh } = useScopedRead(JSON.stringify([subject.id, subject.version]), true, read, errorText);

  const answer = (input: VersionAnswer, key: string, said: string) => void choosing.run(async () => {
    await send(input);
    view(undefined);
    toast(said);
  }, { key });
  const use = (version?: string) => answer({ action: 'use', id: subject.id, version }, version ?? official,
    `${inUseText(subject, version)}${version ? '' : '你改的都在「历史版本」里。'}`);
  const keep = () => answer({ action: 'keep', id: subject.id }, 'keep', '继续用你的。官方下次再更新，还会提示。');

  return { history: current?.data, unread: current?.failure, refresh, viewed, view, choosing, use, keep };
}

function UseButton({ version, primary, small, children, versions: { choosing, use } }: {
  version?: string; primary?: boolean; small?: boolean; children: string; versions: VersionsView;
}) {
  return <Button kind={primary ? 'primary' : 'secondary'} size={small ? 'small' : undefined} disabled={choosing.busy}
    busy={choosing.isBusy(version ?? official)} onClick={() => use(version)}>{children}</Button>;
}

function KeepButton({ small, versions: { choosing, keep } }: { small?: boolean; versions: VersionsView }) {
  return <Button size={small ? 'small' : undefined} disabled={choosing.busy} busy={choosing.isBusy('keep')} onClick={keep}>继续用我的</Button>;
}

export function OfficialUpdate({ versions }: { versions: VersionsView }) {
  const { history, view } = versions;
  return <section className="pf-notice" aria-label="官方有更新">
    <span role="status">官方有更新，你改的没有动。</span>
    <div>
      <Button kind="plain" size="small" disabled={!history?.news} onClick={() => view({ as: 'news' })}>看改了什么</Button>
      <UseButton small versions={versions}>改用官方</UseButton>
      <KeepButton small versions={versions} />
    </div>
  </section>;
}

export function VersionHistory({ subject, note, versions }: { subject: Versioned; note: string; versions: VersionsView }) {
  const [page, setPage] = useState(0);
  const { history, unread, refresh } = versions;
  const rows = history ? rowsOf(history) : [];
  const shown = rows.slice(page * perPage, (page + 1) * perPage);
  return <section className="agents-card agents-history" aria-label="历史版本">
    <header><h2>历史版本</h2></header>
    {unread && <div className="agents-error"><ErrorDetail className="desktop-form-error">{unread}</ErrorDetail><Button size="small" onClick={refresh}>重试</Button></div>}
    {!history && !unread && <p className="agents-empty" role="status">正在读取…</p>}
    <ol>{shown.map(({ version, saved }) => <VersionRow key={version ?? official} subject={subject} version={version} saved={saved} versions={versions} />)}</ol>
    {rows.length > perPage && <Pager page={page} shown={shown.length} perPage={perPage} total={String(rows.length)}
      more={(page + 1) * perPage < rows.length} onTurn={setPage} />}
    {rows.length > 1 && <p className="agents-note">{note}</p>}
  </section>;
}

function rowsOf({ official, versions }: Versions<unknown>): { version?: string; saved: string }[] {
  const local = versions.map(({ version, at }) => ({ version, saved: `${at.slice(-5)} 保存` })).reverse();
  return official ? [{ saved: `${dateMinute(official.at)} 随主机更新` }, ...local] : local;
}

function VersionRow({ subject, version, saved, versions }: { subject: Versioned; version?: string; saved: string; versions: VersionsView }) {
  const name = versionName(subject, version), used = version === subject.version;
  const compared = subject.builtin ? version !== undefined : !used;
  return <li aria-label={name}>
    <span className="agents-row-name"><strong>{name}</strong>{used && <span className="pf-tag" data-tone="blue">当前版本</span>}<small>{saved}</small></span>
    <div>
      <Button kind="plain" size="small" onClick={() => versions.view({ as: 'text', version })}>查看内容</Button>
      {compared && <Button kind="plain" size="small" onClick={() => versions.view({ as: 'changes', version })}>{subject.builtin ? '和官方对照' : '与当前对比'}</Button>}
      {!used && <UseButton small version={version} versions={versions}>用这个版本</UseButton>}
    </div>
  </li>;
}

type DialogProps<Text> = { subject: Versioned; versions: VersionsView<Text>; parts: VersionParts<Text> };

export function VersionDialog<Text>({ subject, versions, parts }: DialogProps<Text>) {
  const { history, viewed } = versions;
  if (!viewed || !history) return null;
  const shown = { subject, history, versions, parts };
  if (viewed.as === 'news') return history.news && <NewsDialog {...shown} news={history.news} />;
  return <OneVersionDialog {...shown} as={viewed.as} version={viewed.version} />;
}

type OpenDialogProps<Text> = DialogProps<Text> & { history: Versions<Text> };

function NewsDialog<Text>({ subject, news, history, versions, parts }: OpenDialogProps<Text> & { news: AgentTextChange[] }) {
  const [mine, setMine] = useState(false);
  const own = history.versions.find(({ version }) => version === subject.version);
  return <Dialog size="large" title={`「${subject.name}」官方有更新`} onClose={() => versions.view(undefined)}
    footer={<><KeepButton versions={versions} /><UseButton primary versions={versions}>改用官方</UseButton></>}>
    <div className="pf-inline-segments agents-changes-side" role="group" aria-label="看哪份差别">
      <button type="button" aria-pressed={!mine} onClick={() => setMine(false)}>官方改了什么</button>
      <button type="button" aria-pressed={mine} onClick={() => setMine(true)}>和我的对照</button>
    </div>
    {mine ? <Changes before="现在的官方" after={versionName(subject, subject.version)} changes={own?.changes ?? []} title={parts.title} />
      : <Changes before="以前的官方" after="现在的官方" changes={news} title={parts.title} />}
    <ChoiceError versions={versions} />
  </Dialog>;
}

function OneVersionDialog<Text>({ subject, as, version, history, versions, parts }: OpenDialogProps<Text> & { as: 'text' | 'changes'; version?: string }) {
  const name = versionName(subject, version), close = () => versions.view(undefined);
  const row = history.versions.find(row => row.version === version);
  const { text } = row ?? history.official!;
  const [before, after] = subject.builtin ? ['官方', name] : [name, `当前版本 ${subject.version}`];
  const title = as === 'text' ? `${subject.name} · ${name}` : `${name} ${subject.builtin ? '和官方对照' : '与当前对比'}`;
  return <Dialog size="large" title={title} onClose={close}
    footer={<><Button onClick={close}>关闭</Button>{version !== subject.version && <UseButton primary version={version} versions={versions}>用这个版本</UseButton>}</>}>
    {as === 'text' ? <WholeText text={text} parts={parts} />
      : <Changes before={before!} after={after!} changes={row!.changes} title={parts.title} />}
    <ChoiceError versions={versions} />
  </Dialog>;
}

export const ChoiceError = ({ versions: { choosing } }: { versions: VersionsView }) =>
  choosing.error && <ErrorDetail className="desktop-form-error" detail={choosing.detail}>{choosing.error}</ErrorDetail>;

function WholeText<Text>({ text, parts }: { text: Text; parts: VersionParts<Text> }) {
  return <div className="agents-version-text">{parts.list(text).map(({ part, text }) => <Fragment key={part}>
    <h3>{parts.title(part)}</h3>
    <SafeSessionMarkdown text={text} asWritten />
  </Fragment>)}</div>;
}

function Changes({ before, after, changes, title }: { before: string; after: string; changes: AgentTextChange[]; title: (part: string) => ReactNode }) {
  if (!changes.length) return <p className="agents-note">两份一样。</p>;
  return <div className="session-tool-diff agents-changes">
    <p className="agents-changes-key"><span data-change="remove">− {before}</span><span data-change="add">＋ {after}</span></p>
    {changes.map(({ part, lines }) => <Fragment key={part}>
      <h3>{title(part)}</h3>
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
