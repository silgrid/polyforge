import type { AutomationText } from './automation.ts';
import type { LaneFiles } from './lane.ts';
import type { AgentTextChange } from './wire/client/contract.ts';

export const shareKinds = ['agent', 'skill', 'workflow', 'automation'] as const;
export type ShareKind = (typeof shareKinds)[number];

export const SHARE_CONTENT_MAX_BYTES = 1 << 20;
export const skillSlugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const isShareKind = (value: unknown): value is ShareKind =>
  shareKinds.includes(value as ShareKind);

export type SharedAgentContent = {
  note: string;
  prompt: string;
  opening?: string;
};

export type SharedSkillContent = {
  name: string;
  when: string;
  text: string;
};

export type SharedWorkflowContent = {
  files: LaneFiles;
};

export type SharedAutomationContent = AutomationText;

export type ShareOrigin = {
  hub: string;
  user: string;
  item: string;
  by: string;
  version: string;
  at: string;
  hash: string;
  seen?: string;
};

export type ShareMark = {
  hub: string;
  hash: string;
};

export type ShareRow = {
  hub: string;
  kind: ShareKind;
  user_id: string;
  user_name: string;
  item: string;
  name: string;
  note: string;
  version: string;
  hash: string;
  shared_at: string;
  mine: boolean;
  removable: boolean;
};

export type ShareHubStatus = {
  hub: string;
  old?: boolean;
  error?: string;
};

export type SharesReply = {
  hubs: ShareHubStatus[];
  rows: ShareRow[];
};

export type ShareTextCompare = {
  news: AgentTextChange[];
  mine: AgentTextChange[];
};

export type ShareContentByKind = {
  agent: SharedAgentContent;
  skill: SharedSkillContent;
  workflow: SharedWorkflowContent;
  automation: SharedAutomationContent;
};

export type ShareCompareByKind = {
  agent: ShareTextCompare;
  skill: ShareTextCompare;
  workflow: SharedWorkflowContent;
  automation: ShareTextCompare;
};

export type ShareContentReply<K extends ShareKind = ShareKind> = K extends ShareKind
  ? {
      row: ShareRow & { kind: K };
      content: ShareContentByKind[K];
      compare?: ShareCompareByKind[K];
    }
  : never;

export type ShareAction =
  | { action: 'publish'; kind: ShareKind; hub: string; id: string; version: string }
  | { action: 'withdraw'; kind: ShareKind; hub: string; user: string; item: string }
  | { action: 'install'; kind: ShareKind; hub: string; user: string; item: string; as?: string }
  | { action: 'adopt'; kind: ShareKind; id: string; hash?: string }
  | { action: 'keep'; kind: ShareKind; id: string; hash: string };

export type SharePublishReply = { ok: true; row: ShareRow };
export type ShareInstallReply = { ok: true; id: string };
export type ShareOkReply = { ok: true };
export type ShareWriteReply = SharePublishReply | ShareInstallReply | ShareOkReply;
export type ShareWriteReplyFor<A extends ShareAction> =
  A extends { action: 'install' } ? ShareInstallReply
  : A extends { action: 'publish' } ? SharePublishReply
  : ShareOkReply;

export function installedAs<T extends { origin?: ShareOrigin }>(
  kind: ShareKind,
  row: Pick<ShareRow, 'hub' | 'kind' | 'user_id' | 'item'>,
  items: readonly T[],
): T | undefined {
  if (row.kind !== kind) return undefined;
  return items.find(
    item =>
      item.origin?.hub === row.hub &&
      item.origin?.user === row.user_id &&
      item.origin?.item === row.item,
  );
}

export function hasNews(
  kind: ShareKind,
  origin: ShareOrigin | undefined,
  rows: readonly ShareRow[],
  shared?: readonly ShareMark[],
): ShareRow | undefined {
  if (!origin) return undefined;
  const row = rows.find(
    entry =>
      entry.kind === kind &&
      entry.hub === origin.hub &&
      entry.user_id === origin.user &&
      entry.item === origin.item,
  );
  if (!row) return undefined;
  if (row.hash === origin.hash) return undefined;
  if (origin.seen !== undefined && row.hash === origin.seen) return undefined;
  if (shared?.some(mark => mark.hub === row.hub && mark.hash === row.hash)) return undefined;
  return row;
}

export function onlineMark(
  kind: ShareKind,
  marks: readonly ShareMark[] | undefined,
  id: string,
  rows: readonly ShareRow[],
): ShareRow[] {
  if (!marks?.length) return [];
  return rows.filter(
    row =>
      row.mine &&
      row.kind === kind &&
      row.item === id &&
      marks.some(mark => mark.hub === row.hub && mark.hash === row.hash),
  );
}
