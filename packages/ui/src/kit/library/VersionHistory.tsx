import { Fragment, useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { AgentTextChange, ShareHubStatus, ShareMark, ShareOrigin, ShareRow, ShareTextCompare, Version, Versions } from '@polyforge/contract';
import { useScopedRead } from '../after-outage.ts';
import { dateMinute } from '../format.ts';
import { Pager } from '../Pager.tsx';
import { SafeSessionMarkdown } from '../SafeSessionMarkdown.tsx';
import { NewsCompareDialog, ShareNewsNotice, useShareNewsActions, useShareVersionDialogs } from '../shares/ShareDialogs.tsx';
import { publishableHubs, shareAuthor, shareHistoryNote } from '../shares/shares.ts';
import type { SharesState } from '../shares/shares.ts';
import { Button, Dialog, ErrorDetail, toast, useAction } from '../ui/index.ts';
import './library.css';

type Kind = { builtin: boolean; origin?: ShareOrigin };
export type Versioned = Kind & { id: string; name: string; version?: string; fixed?: string; shared?: ShareMark[] };
export type VersionAnswer = { action: 'use'; id: string; version?: string } | { action: 'keep'; id: string };
export type VersionParts<Text> = { list: (text: Text) => { part: string; text: string }[]; title: (part: string) => ReactNode };
export type ReadShareCompare = (news: ShareRow, signal: AbortSignal) => Promise<ShareTextCompare | undefined>;
type Viewed = { as: 'text' | 'changes'; version?: string } | { as: 'news' } | { as: 'share-news' };
type VersionsView<Text = unknown> = ReturnType<typeof useVersions<Text>>;

const perPage = 10;
const official = 'official';
const signs = { add: '＋', remove: '−' };

export const versionName = ({ builtin, origin }: Kind, version?: string) =>
  version ? `${builtin || origin ? '自定义 ' : ''}${version}` : origin ? `AIHub ${origin.version}` : '官方';

export const inUseText = (kind: Kind, version?: string) =>
  !version && kind.origin
    ? `当前使用的是 AIHub ${kind.origin.version}。`
    : `当前使用的是${kind.builtin || kind.origin ? '' : ' '}${versionName(kind, version)}。`;

export function savedToast(kind: Kind, saved: { overwrite?: true; version?: string; newVersion?: string }, unchanged: string) {
  if (saved.overwrite && saved.version) return `已覆盖 ${versionName(kind, saved.version)}。`;
  if (saved.newVersion) return `已保存，${inUseText(kind, saved.newVersion)}`;
  return unchanged;
}

export function useVersions<Text>(subject: Versioned, readVersions: (id: string, signal: AbortSignal) => Promise<Versions<Text>>,
  send: (input: VersionAnswer) => Promise<unknown>) {
  const [viewed, view] = useState<Viewed>();
  const choosing = useAction();
  const read = useCallback((signal: AbortSignal) => readVersions(subject.id, signal), [subject.id, readVersions]);
  const { current, refresh } = useScopedRead(JSON.stringify([subject.id, subject.version, subject.origin?.hash, subject.shared?.length]), true, read, errorText);

  const answer = (input: VersionAnswer, key: string, said: string) => void choosing.run(async () => {
    await send(input);
    view(undefined);
    toast(said);
  }, { key });
  const use = (version?: string) => answer({ action: 'use', id: subject.id, version }, version ?? official,
    `${inUseText(subject, version)}${version ? '' : '你的修改都在「历史版本」里。'}`);
  const keep = () => answer({ action: 'keep', id: subject.id }, 'keep', '继续使用当前版本。官方下次更新时仍会提示。');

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
    <span role="status">官方有更新，你的修改不受影响。</span>
    <div>
      <Button kind="plain" size="small" disabled={!history?.news} onClick={() => view({ as: 'news' })}>查看改动</Button>
      <UseButton small versions={versions}>改用官方</UseButton>
      <KeepButton small versions={versions} />
    </div>
  </section>;
}

export function ShareUpdate({ subject, news, shares, versions, onChanged }: {
  subject: Versioned;
  news: ShareRow;
  shares: SharesState;
  versions: VersionsView;
  onChanged: () => void;
}) {
  const { action, adopt, keep, dialog } = useShareNewsActions(shares, subject.id, news, () => {
    onChanged();
    versions.refresh();
  }, { name: subject.name });

  return <>
    <ShareNewsNotice news={news} busy={action.busy} activeAction={action.active}
      onCompare={() => versions.view({ as: 'share-news' })} onAdopt={adopt} onKeep={keep} />
    {action.error && !versions.viewed && <ErrorDetail className="desktop-form-error" detail={action.detail}>{action.error}</ErrorDetail>}
    {dialog}
  </>;
}

type HistoryEntry = { version?: string; saved: string; shared?: ShareMark[] };

function rowsOf(subject: Versioned, { official, versions }: Versions<unknown>, shares?: SharesState): HistoryEntry[] {
  const local = versions.map(({ version, at, shared }: Version<unknown>) => ({ version, saved: `${at.slice(-5)} 保存`, shared })).reverse();
  if (!official) return local;
  const saved = subject.origin
    ? `${dateMinute(subject.origin.at)} ${shareAuthor(subject.origin, shares)}公开`
    : `${dateMinute(official.at)} 随主机更新`;
  return [{ saved }, ...local];
}

export function VersionHistory({ subject, note, versions, shares, onShareChanged }: {
  subject: Versioned;
  note: string;
  versions: VersionsView;
  shares?: SharesState;
  onShareChanged?: () => void;
}) {
  const [page, setPage] = useState(0);
  const { history, unread, refresh } = versions;
  const shareDialogs = useShareVersionDialogs(shares, subject.id, subject.name, () => {
    onShareChanged?.();
    refresh();
  });
  const rows = history ? rowsOf(subject, history, shares) : [];
  const shown = rows.slice(page * perPage, (page + 1) * perPage);
  const footerNote = rows.length > 1
    ? `${note}${subject.fixed ? '' : ` ${shareHistoryNote}`}`
    : rows.length === 1 && !subject.fixed ? shareHistoryNote : undefined;

  return <section className="agents-card agents-history" aria-label="历史版本">
    <header><h2>历史版本</h2></header>
    {unread && <div className="agents-error"><ErrorDetail className="desktop-form-error">{unread}</ErrorDetail><Button size="small" onClick={refresh}>重试</Button></div>}
    {!history && !unread && <p className="agents-empty" role="status">正在读取…</p>}
    <ol>{shown.map(entry => <VersionRow key={entry.version ?? official} subject={subject} entry={entry} versions={versions}
      shares={shares} onPublish={shareDialogs.openPublish} onWithdraw={shareDialogs.openWithdraw} />)}</ol>
    {rows.length > perPage && <Pager page={page} shown={shown.length} perPage={perPage} total={String(rows.length)}
      more={(page + 1) * perPage < rows.length} onTurn={setPage} />}
    {footerNote && <p className="agents-note">{footerNote}</p>}
    {shareDialogs.dialogs}
  </section>;
}

function VersionRow({ subject, entry: { version, saved, shared }, versions, shares, onPublish, onWithdraw }: {
  subject: Versioned;
  entry: HistoryEntry;
  versions: VersionsView;
  shares?: SharesState;
  onPublish: (target: { version: string; label: string; hubs: ShareHubStatus[] }) => void;
  onWithdraw: (rows: ShareRow[]) => void;
}) {
  const name = versionName(subject, version);
  const used = version === subject.version;
  const hasOfficial = subject.builtin || Boolean(subject.origin);
  const compared = hasOfficial ? version !== undefined : !used;
  const compareLabel = subject.origin ? '对照原版' : subject.builtin ? '和官方对照' : '与当前对比';
  const shareInfo = version && !subject.fixed && shares
    ? publishableHubs(shares.readyHubs, shared, subject.id, shares.rows, shares.kind)
    : undefined;
  const online = shareInfo?.online ?? [];
  const available = shareInfo?.available ?? [];
  const meta = online.length ? `${saved} · 已公开到 ${online.map(row => row.hub).join('、')}` : saved;

  return <li aria-label={name}>
    <span className="agents-row-name">
      <strong>{name}</strong>
      {used && <span className="pf-tag" data-tone="blue">当前版本</span>}
      {online.length > 0 && <span className="pf-tag" data-tone="green">已公开</span>}
      <small>{meta}</small>
    </span>
    <div>
      <Button kind="plain" size="small" onClick={() => versions.view({ as: 'text', version })}>查看内容</Button>
      {compared && <Button kind="plain" size="small" onClick={() => versions.view({ as: 'changes', version })}>{compareLabel}</Button>}
      {!used && <UseButton small version={version} versions={versions}>用这个版本</UseButton>}
      {version && available.length > 0 && <Button size="small" onClick={() => onPublish({ version, label: name, hubs: available })}>公开</Button>}
      {online.length > 0 && <Button size="small" kind="danger-outline" onClick={() => onWithdraw(online)}>取消公开</Button>}
    </div>
  </li>;
}

type DialogProps<Text> = {
  subject: Versioned;
  versions: VersionsView<Text>;
  parts: VersionParts<Text>;
  shareNews?: ShareRow;
  shares?: SharesState;
  readShareCompare?: ReadShareCompare;
  onShareChanged?: () => void;
};

export function VersionDialog<Text>({ subject, versions, parts, shareNews, shares, readShareCompare, onShareChanged }: DialogProps<Text>) {
  const { history, viewed } = versions;
  if (!viewed) return null;
  if (viewed.as === 'share-news') {
    return shareNews && shares && subject.origin && readShareCompare
      ? <ShareNewsDialog subject={subject} news={shareNews} shares={shares} versions={versions} parts={parts}
          readShareCompare={readShareCompare} onChanged={onShareChanged} />
      : null;
  }
  if (!history) return null;
  const shown = { subject, history, versions, parts };
  if (viewed.as === 'news') return history.news && <NewsDialog {...shown} news={history.news} />;
  return <OneVersionDialog {...shown} as={viewed.as} version={viewed.version} />;
}

type OpenDialogProps<Text> = { subject: Versioned; versions: VersionsView<Text>; parts: VersionParts<Text>; history: Versions<Text> };

function ShareNewsDialog<Text>({ subject, news, shares, versions, parts, readShareCompare, onChanged }: {
  subject: Versioned;
  news: ShareRow;
  shares: SharesState;
  versions: VersionsView<Text>;
  parts: VersionParts<Text>;
  readShareCompare: ReadShareCompare;
  onChanged?: () => void;
}) {
  const read = useCallback(
    (signal: AbortSignal) => readShareCompare(news, signal),
    [readShareCompare, news.hub, news.user_id, news.item, news.hash],
  );
  const { current, refresh } = useScopedRead(`${news.hash}:${subject.id}:${subject.version ?? ''}`, true, read, errorText);
  const compare = current?.data;
  const close = () => versions.view(undefined);
  const shareActions = useShareNewsActions(shares, subject.id, news, () => {
    onChanged?.();
    versions.refresh();
    close();
  }, { name: subject.name });

  return <>
    <NewsCompareDialog title={`「${subject.name}」有新版本`} upstreamLabel="新版本改动"
      busy={shareActions.action.busy} loading={!compare && !current?.failure} loadError={current?.failure}
      onRetry={refresh} onClose={close} footer={shareActions.footer} error={shareActions.error}
      upstream={compare && (
        <Changes
          before={`已安装的 ${subject.origin!.version}`}
          after={`新版本 ${news.version}`}
          changes={compare.news}
          title={parts.title}
        />
      )}
      mine={subject.version && compare
        ? (
          <Changes
            before={`新版本 ${news.version}`}
            after={versionName(subject, subject.version)}
            changes={compare.mine}
            title={parts.title}
          />
        )
        : undefined} />
    {shareActions.dialog}
  </>;
}

function NewsDialog<Text>({ subject, news, history, versions, parts }: OpenDialogProps<Text> & { news: AgentTextChange[] }) {
  const own = history.versions.find(({ version }) => version === subject.version);
  return <NewsCompareDialog title={`「${subject.name}」官方有更新`} upstreamLabel="官方改动"
    busy={versions.choosing.busy} onClose={() => versions.view(undefined)}
    footer={<><KeepButton versions={versions} /><UseButton primary versions={versions}>改用官方</UseButton></>}
    error={<ChoiceError versions={versions} />}
    upstream={<Changes before="旧版官方" after="新版官方" changes={news} title={parts.title} />}
    mine={<Changes before="新版官方" after={versionName(subject, subject.version)} changes={own?.changes ?? []} title={parts.title} />} />;
}

function OneVersionDialog<Text>({ subject, as, version, history, versions, parts }: OpenDialogProps<Text> & { as: 'text' | 'changes'; version?: string }) {
  const name = versionName(subject, version);
  const close = () => versions.view(undefined);
  const row = history.versions.find(item => item.version === version);
  const { text } = row ?? history.official!;
  const hasOfficial = subject.builtin || Boolean(subject.origin);
  const baseLabel = versionName(subject);
  const [before, after] = hasOfficial ? [baseLabel, name] : [name, `当前版本 ${subject.version}`];
  const title = as === 'text' ? `${subject.name} · ${name}` : `${name} ${subject.origin ? `对照 ${baseLabel}` : subject.builtin ? '和官方对照' : '与当前对比'}`;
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
  if (!changes.length) return <p className="agents-note">内容相同。</p>;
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
    {same > 0 && <small>其余 {same} 行相同。</small>}
  </>;
}
