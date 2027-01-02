import { randomUUID } from 'node:crypto';
import {
  object as record,
  type Agent, type AgentText, type AgentTextChange,
  type SharedAgentContent, type ShareMark, type ShareOrigin,
} from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { liaisonAgent } from './liaison-agent.ts';
import type { Versions } from './versions.ts';

const reusableAgentId = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

type ShareOwnAgent = Pick<Agent, 'id' | 'name'> & AgentText & { origin?: ShareOrigin };
type ShareSaved = {
  own: ShareOwnAgent[];
  versions: Record<string, Versions<AgentText>>;
};

export type AgentSharesDeps<Saved extends ShareSaved> = {
  agentFields: {
    name: (value: unknown) => { name: string };
    note: (value: unknown) => { note: string };
    prompt: (value: unknown) => { prompt: string };
    opening: (value: unknown) => Pick<Agent, 'opening'>;
  };
  officialOf: (id: unknown) => unknown;
  textOf: (text: AgentText) => AgentText;
  changesBetween: (before: AgentText, after: AgentText) => AgentTextChange[];
  savedAs: (text: AgentText, at?: Date) => NonNullable<Versions<AgentText>['official']>;
  markShared: <K extends Versions<AgentText>>(kept: K, version: unknown, mark: ShareMark) => K;
  versionText: (kept: Versions<AgentText>, version: unknown) => AgentText;
  load: () => Saved;
  loadForWrite: () => Saved;
  list: (saved: Saved) => Agent[];
  write: (saved: Saved) => void;
};

export function createAgentShares<Saved extends ShareSaved>(deps: AgentSharesDeps<Saved>) {
  const {
    agentFields, officialOf, textOf, changesBetween, savedAs, markShared, versionText, load, loadForWrite, list, write,
  } = deps;

  function parseSharedAgent(raw: unknown): SharedAgentContent {
    const data = record(raw);
    if (!data) throw failure(400, '智能体内容读不懂（要写成一个对象）。');
    const { note } = agentFields.note(data.note ?? '');
    const { prompt } = agentFields.prompt(data.prompt);
    const { opening } = data.opening === undefined ? {} : agentFields.opening(data.opening);
    return { note, prompt, ...(opening && { opening }) };
  }

  function chooseAgentId(candidate: string, saved: Saved): string {
    const taken = officialOf(candidate) || saved.own.some(row => row.id === candidate);
    return reusableAgentId.test(candidate) && !taken ? candidate : randomUUID();
  }

  function installedAgent(saved: Saved, id: string): { row: ShareOwnAgent; kept: Versions<AgentText> } {
    const row = saved.own.find(agent => agent.id === id);
    if (!row) throw failure(404, '这个智能体已经不在了。');
    const kept = saved.versions[id]!;
    if (!row.origin || !kept.official) throw failure(409, '这个智能体不是从 AIHub 安装的。');
    return { row, kept };
  }

  function takeShare(id: string, version: string) {
    if (id === liaisonAgent) throw failure(409, '联络员不能公开。');
    const saved = load();
    const agent = list(saved).find(row => row.id === id);
    if (!agent) throw failure(404, '这个智能体已经不在了。');
    const text = versionText(saved.versions[id]!, version);
    const content: SharedAgentContent = {
      note: text.note,
      prompt: text.prompt,
      ...(text.opening && { opening: text.opening }),
    };
    return { item: agent.id, name: agent.name, note: text.note, version, content };
  }

  function markAgentShare(id: string, version: string, mark: ShareMark): void {
    const saved = loadForWrite();
    const exists = Boolean(officialOf(id)) || saved.own.some(row => row.id === id);
    if (!exists) throw failure(404, '这个智能体已经不在了。');
    saved.versions[id] = markShared(saved.versions[id] ?? {}, version, mark);
    write(saved);
  }

  function installShare(received: { name: string; content: unknown; origin: ShareOrigin }, as?: string): { id: string } {
    const content = parseSharedAgent(received.content);
    const { name } = agentFields.name(as ?? received.name);
    const saved = loadForWrite();
    if (list(saved).some(agent => agent.name === name)) {
      throw failure(409, `已有同名「${name}」的智能体，请更换名称。`, { reason: 'taken' });
    }
    const { origin } = received;
    const id = chooseAgentId(origin.item, saved);
    saved.own.push({ id, name, ...content, origin });
    saved.versions[id] = { official: savedAs(content, new Date(origin.at)) };
    write(saved);
    return { id };
  }

  function compareShare(id: string, rawContent: unknown): { news: AgentTextChange[]; mine: AgentTextChange[] } {
    const incoming = parseSharedAgent(rawContent);
    const saved = load();
    const { row, kept } = installedAgent(saved, id);
    return {
      news: changesBetween(kept.official!, incoming),
      mine: changesBetween(incoming, textOf(row)),
    };
  }

  function adoptShare(id: string, rawContent: unknown, nextOrigin: ShareOrigin): void {
    const incoming = parseSharedAgent(rawContent);
    const saved = loadForWrite();
    const { row, kept } = installedAgent(saved, id);
    row.origin = nextOrigin;
    Object.assign(row, { note: undefined, prompt: undefined, opening: undefined, openings: undefined }, incoming);
    kept.official = savedAs(incoming, new Date(nextOrigin.at));
    delete kept.using;
    delete kept.seen;
    write(saved);
  }

  function keepShare(id: string, hash: string): void {
    const saved = loadForWrite();
    const { row } = installedAgent(saved, id);
    row.origin = { ...row.origin!, seen: hash };
    write(saved);
  }

  function shareOrigin(id: string): ShareOrigin | undefined {
    return load().own.find(agent => agent.id === id)?.origin;
  }

  return {
    take: takeShare,
    mark: markAgentShare,
    install: installShare,
    compare: compareShare,
    adopt: adoptShare,
    keep: keepShare,
    origin: shareOrigin,
  };
}
