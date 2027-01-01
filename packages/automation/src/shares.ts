import {
  object as record,
  type AgentTextChange,
  type SharedAutomationContent,
  type ShareMark,
  type ShareOrigin,
} from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { checkedSlug } from '@polyforge/session/host';
import { checkedAutomationContent } from './drafts.ts';
import type { createAutomationRunner } from './runner.ts';
import type { createAutomationScheduler } from './scheduler.ts';
import {
  automationChanges,
  automationInUse,
  automationVersions,
  pickAutomationText,
  type createAutomationStore,
  type KeptAutomation,
  type SavedAutomations,
} from './store.ts';

function parseSharedAutomation(raw: unknown): SharedAutomationContent {
  const data = record(raw);
  if (!data) throw failure(400, '自动化任务内容读不懂（要写成一个对象）。');
  return pickAutomationText(checkedAutomationContent(data));
}

function installedAutomation(saved: SavedAutomations, id: string): KeptAutomation {
  if (!Object.hasOwn(saved, id)) throw failure(404, '没有这个自动化任务。');
  const kept = saved[id]!;
  if (!kept.origin || !kept.official) throw failure(409, '这个自动化任务不是从 AIHub 安装的。');
  return kept;
}

export function createAutomationShares({
  store,
  runner,
  scheduler,
  serial,
  changed,
}: {
  store: ReturnType<typeof createAutomationStore>;
  runner: ReturnType<typeof createAutomationRunner>;
  scheduler: ReturnType<typeof createAutomationScheduler>;
  serial: <T>(task: () => Promise<T>) => Promise<T>;
  changed: (id?: string) => void;
}) {
  function takeShare(id: string, version: string) {
    const saved = store.loadAutomations();
    if (!Object.hasOwn(saved, id)) throw failure(404, '没有这个自动化任务。');
    const picked = automationVersions.versionText(saved[id]!, version);
    const content: SharedAutomationContent = pickAutomationText(picked);
    return { item: id, name: picked.name, note: picked.note, version, content };
  }

  function markShare(id: string, version: string, mark: ShareMark): void {
    const saved = store.loadAutomations();
    if (!Object.hasOwn(saved, id)) throw failure(404, '没有这个自动化任务。');
    saved[id] = automationVersions.markShared(saved[id]!, version, mark);
    store.saveAutomations(saved);
    changed(id);
  }

  function installShare(received: { content: unknown; origin: ShareOrigin }, as?: string): { id: string } {
    const content = parseSharedAutomation(received.content);
    const slug = checkedSlug(as ?? received.origin.item);
    const saved = store.loadAutomations();
    if (Object.hasOwn(saved, slug)) {
      throw failure(409, `调用名「${slug}」已被占用，请换一个。`, { reason: 'taken' });
    }
    saved[slug] = {
      origin: received.origin,
      official: automationVersions.savedAs(content, new Date(received.origin.at)),
    };
    store.saveAutomations(saved);
    const states = store.loadStates();
    states[slug] = { enabled: false, runs: [] };
    store.saveStates(states);
    runner.writeScriptFiles(slug, content.script);
    changed(slug);
    return { id: slug };
  }

  function compareShare(id: string, rawContent: unknown): { news: AgentTextChange[]; mine: AgentTextChange[] } {
    const incoming = parseSharedAutomation(rawContent);
    const saved = store.loadAutomations();
    const kept = installedAutomation(saved, id);
    return {
      news: automationChanges(kept.official!, incoming),
      mine: automationChanges(incoming, automationInUse(kept)),
    };
  }

  async function adoptShare(id: string, rawContent: unknown, nextOrigin: ShareOrigin): Promise<void> {
    const incoming = parseSharedAutomation(rawContent);
    const saved = store.loadAutomations();
    const kept = installedAutomation(saved, id);
    const before = automationInUse(kept);
    kept.origin = nextOrigin;
    kept.official = automationVersions.savedAs(incoming, new Date(nextOrigin.at));
    delete kept.using;
    delete kept.seen;
    store.saveAutomations(saved);
    const after = automationInUse(kept);
    runner.writeScriptFiles(id, after.script);
    await scheduler.applyScheduleChange(id, before, after);
    changed(id);
  }

  function keepShare(id: string, hash: string): void {
    const saved = store.loadAutomations();
    const kept = installedAutomation(saved, id);
    kept.origin = { ...kept.origin!, seen: hash };
    store.saveAutomations(saved);
    changed(id);
  }

  function shareOrigin(id: string): ShareOrigin | undefined {
    return store.loadAutomations()[id]?.origin;
  }

  return {
    take: (id: string, version: string) => serial(async () => takeShare(id, version)),
    mark: (id: string, version: string, mark: ShareMark) => serial(async () => markShare(id, version, mark)),
    install: (received: { content: unknown; origin: ShareOrigin }, as?: string) =>
      serial(async () => installShare(received, as)),
    compare: (id: string, rawContent: unknown) => serial(async () => compareShare(id, rawContent)),
    adopt: (id: string, rawContent: unknown, nextOrigin: ShareOrigin) =>
      serial(() => adoptShare(id, rawContent, nextOrigin)),
    keep: (id: string, hash: string) => serial(async () => keepShare(id, hash)),
    origin: (id: string) => serial(async () => shareOrigin(id)),
  };
}
