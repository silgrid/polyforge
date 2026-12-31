import { catalogModel, harnessEfforts, readPicks, sameModel } from '@polyforge/contract';
import type { Catalog, Harness, HarnessPicks, SessionCommand, SessionCommands } from '@polyforge/contract';
import { PfError, failure } from '@polyforge/kernel';
import type { AccessCapability, Adapter, Runtime } from './adapters/types.ts';
import { permissionRefusal } from './permissions.ts';
import { switchRefusal } from './refusals.ts';
import type { Session, SessionStore } from './store.ts';

type KeptRead<T> = { result: Promise<T | null>; account: string | undefined; expiresAt: number };

const noHarnessCommands = '工作流编辑会话和启动智能体会话不提供扩展命令与技能。';

function selection(value: unknown, harness: Harness): HarnessPicks {
  const picks = readPicks(value, harness);
  if (!picks || Boolean(picks.model) === Boolean(picks.effort)) {
    throw failure(400, '请选择一个有效的模型或 Effort。', { accepted: false });
  }
  return picks;
}

export type OptionsSlot = {
  starting?: Promise<Runtime>;
  runtime?: Runtime;
  retiring?: boolean;
  listing?: boolean;
};

export type OptionsDeps = {
  store: SessionStore;
  session: Session;
  adapter: Adapter;
  slot(): OptionsSlot | undefined;
  start(slot: OptionsSlot, stateDir: string): Promise<Runtime>;
  isHeld(): boolean;
  isBusyToList(): boolean;
  hasTurn(): boolean;
  awaitingInput(): boolean;
  setControlling(value: boolean): void;
  authorizeCommand(): void;
  busy(): PfError;
  permissionCapability(requested?: HarnessPicks): Promise<AccessCapability | undefined>;
  onIdle(): void;
};

export class HostOptions {
  private catalogRead?: KeptRead<Catalog>;
  private commandRead?: KeptRead<SessionCommand[]>;
  private readonly deps: OptionsDeps;

  constructor(deps: OptionsDeps) {
    this.deps = deps;
  }

  private catalog(): Promise<Catalog | null> {
    this.catalogRead = this.keptRead(this.catalogRead, async () => {
      const catalog = await this.deps.adapter.catalog?.(this.deps.session.cwd) ?? null;
      if (!catalog || !this.deps.session.kind) return catalog;
      const taken = harnessEfforts[this.deps.session.harness];
      return { ...catalog, models: catalog.models.map(row => ({ ...row, efforts: row.efforts?.filter(level => taken.includes(level)) })) };
    });
    return this.catalogRead.result;
  }

  private keptRead<T>(kept: KeptRead<T> | undefined, read: () => Promise<T | null>): KeptRead<T> {
    const account = this.deps.adapter.account?.().key;
    if (kept && kept.account === account && kept.expiresAt > Date.now()) return kept;
    const result = read().catch(() => null);
    const next = { result, account, expiresAt: Infinity };
    void result.then(value => { next.expiresAt = value ? Date.now() + 30_000 : 0; });
    return next;
  }

  forgetCatalog(): void {
    this.catalogRead = this.commandRead = undefined;
  }

  async commands(verify: () => void): Promise<SessionCommands> {
    this.deps.authorizeCommand();
    if (this.deps.session.kind) return { commands: [], unavailable: noHarnessCommands };
    let commands: SessionCommand[];
    if (this.deps.adapter.commands) {
      this.commandRead = this.keptRead(this.commandRead, () => this.deps.adapter.commands!(this.deps.session.cwd));
      const [described, live] = await Promise.all([
        this.commandRead.result,
        this.deps.slot()?.runtime?.commands?.().catch(() => undefined),
      ]);
      if (!described && !live) throw failure(502, '未能读取 Claude 的命令列表。', { accepted: false });
      const descriptions = new Map(described?.map(command => [command.name, command.description]));
      commands = live?.map(({ name, source }) => {
        const description = descriptions.get(name);
        return { name, ...(description ? { description } : {}), source };
      }) ?? described!;
    } else {
      const slot = this.deps.slot() ?? {};
      if (this.deps.isBusyToList() || slot.retiring) throw this.deps.busy();
      let starting = slot.starting;
      if (!slot.runtime && !starting) {
        slot.listing = true;
        starting = this.deps.start(slot, this.deps.store.runtimeDir(this.deps.session.id)).finally(() => { slot.listing = false; });
      }
      const runtime = slot.runtime ?? await starting!;
      try { commands = await runtime.commands?.() ?? []; }
      catch { throw failure(502, '运行时没有报告命令列表。', { accepted: false }); }
    }
    verify();
    return { commands };
  }

  snapshot() {
    const { busy: _busy, ...runtime } = this.deps.slot()?.runtime?.options?.() ?? {};
    const switchRefused = switchRefusal(this.deps.session);
    return { requested: this.deps.session.requested ?? {}, runtime, locked: this.deps.isHeld(), ...(switchRefused && { switchRefused }) };
  }

  async harnessOptions(includeCatalog: boolean, verify: () => void) {
    this.deps.authorizeCommand();
    const catalog = includeCatalog ? await this.catalog() : undefined;
    verify();
    return { ...this.snapshot(), catalog };
  }

  async configureHarness(input: unknown, verify: () => void) {
    this.deps.authorizeCommand();
    const current = this.deps.slot();
    const listing = current?.listing ? current.starting : undefined;
    if (listing) {
      await listing.catch(() => undefined);
      verify();
    }
    if (this.snapshot().locked) throw this.deps.busy();
    const change = selection(input, this.deps.session.harness);
    this.deps.setControlling(true);
    try {
      const catalog = await this.catalog();
      verify();
      this.deps.authorizeCommand();
      const slot = this.deps.slot();
      const runtime = slot?.runtime;
      const observed = runtime?.options?.();
      if (this.deps.hasTurn() || observed?.busy || this.deps.awaitingInput()) throw this.deps.busy();
      const old = this.deps.session.requested ?? {};
      const model = catalogModel(catalog, change.model ?? old.model ?? observed?.model ?? catalog?.defaultModel);
      const selected = change.model && catalog?.models.find(row => sameModel(row, change.model));
      const efforts = observed?.efforts && (!old.model || sameModel(old.model, observed.model)) ? observed.efforts : model?.efforts;
      if (change.model && !selected) throw failure(409, '主机的模型目录未报告此模型。', { accepted: false });
      if (change.effort && !efforts?.includes(change.effort)) {
        throw failure(409, '主机未报告当前模型支持此 Effort。', { accepted: false });
      }
      const requested: HarnessPicks = { ...old, ...change };
      if (selected && old.effort && !selected.efforts?.includes(old.effort)) delete requested.effort;
      const access = this.deps.session.access;
      if (selected && access && this.deps.adapter.accessCapability) {
        const capability = await this.deps.permissionCapability(requested);
        verify();
        this.deps.authorizeCommand();
        if (slot !== this.deps.slot() || this.deps.hasTurn()
          || runtime?.options?.().busy || this.deps.awaitingInput()) {
          throw this.deps.busy();
        }
        const refusal = permissionRefusal(access, capability);
        if (refusal) throw failure(409, refusal, { accepted: false });
      }
      if (runtime) {
        if (!runtime.configure) throw failure(409, '运行时不支持修改选项。', { accepted: false });
        try { await runtime.configure(change); }
        catch { throw failure(502, '运行时未确认选项变更，请查看当前值。', { accepted: false }); }
        // Save the result even if the browser disconnects while the runtime acknowledges it.
      }
      this.deps.store.update(this.deps.session, { requested });
    } finally {
      this.deps.setControlling(false);
      this.deps.onIdle();
    }
    return this.snapshot();
  }
}
