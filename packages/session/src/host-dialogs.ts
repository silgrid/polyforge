import { randomUUID } from 'node:crypto';
import { failure } from '@polyforge/kernel';
import type { Runtime } from './adapters/types.ts';
import type { Data } from './errors.ts';
import type { ToolCall } from './host-tools.ts';
import type { WorkClock } from './work-clock.ts';

/** `holds`: the turn waits for the answer; a sub-agent in the background asks beside it. */
type Dialog = { nativeId: string; event: Data; holds: boolean };

export type DialogDeps = {
  activeRuntime(): Runtime | undefined;
  isControlling(): boolean;
  setControlling(value: boolean): void;
  authorizeCommand(): void;
  interrupt(message: string): void;
  onIdle(): void;
  publish(event: Data): void;
  turn(): { tools: Map<string, ToolCall>; clock: WorkClock } | undefined;
};

export class HostDialogs {
  private readonly dialogs = new Map<string, Dialog>();
  private readonly deps: DialogDeps;

  constructor(deps: DialogDeps) {
    this.deps = deps;
  }

  get size(): number { return this.dialogs.size; }

  replay(listener: (event: Data) => void): void {
    for (const dialog of this.dialogs.values()) listener(dialog.event);
  }

  clear(): void {
    this.dialogs.clear();
  }

  closeNative(nativeId: unknown): void {
    for (const [id, dialog] of this.dialogs) if (dialog.nativeId === nativeId) this.close(id);
  }

  closeTurn(): void {
    for (const [id, dialog] of this.dialogs) if (!dialog.event.agent) this.close(id);
  }

  closeAll(): void {
    for (const id of this.dialogs.keys()) this.close(id);
  }

  async answer(id: string, input: Data): Promise<void> {
    const dialog = this.dialogs.get(id);
    const runtime = this.deps.activeRuntime();
    if (!dialog || !runtime?.answer) throw failure(409, 'Input request is closed or unavailable.');
    if (this.deps.isControlling()) throw failure(409, 'Another session command is in progress.');
    const answer = this.validateAnswer(dialog, input);
    try { this.deps.authorizeCommand(); }
    catch (error) {
      this.deps.interrupt('Session working directory is no longer authorized.');
      throw error;
    }
    this.deps.setControlling(true);
    this.close(id);
    try { await runtime.answer(dialog.nativeId, answer); }
    catch { throw failure(502, 'Runtime did not confirm the input response.'); }
    finally {
      this.deps.setControlling(false);
      this.deps.onIdle();
    }
  }

  open(event: Data): void {
    const { id, method, title, expiresAt } = event;
    if (typeof id !== 'string' || !id || id.length > 512 || typeof title !== 'string') return;
    if (expiresAt !== undefined && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= Date.now())) return;
    if (method === 'confirm' ? typeof event.message !== 'string'
      : method === 'select' ? !Array.isArray(event.options) || !event.options.every(option => typeof option === 'string')
      : method !== 'input' && method !== 'editor' && method !== 'questions') return;
    for (const dialog of this.dialogs.values()) if (dialog.nativeId === id) return;
    // Public IDs belong to this request and must not address a later runtime generation.
    const publicId = randomUUID();
    const publicEvent = { ...event, id: publicId };
    const turn = this.deps.turn();
    const holds = !event.agent || [...turn?.tools.values() ?? []].some(call => !call.ended && call.saved.agent);
    this.dialogs.set(publicId, { nativeId: id, event: publicEvent, holds });
    if (holds) turn?.clock.pause();
    this.deps.publish(publicEvent);
  }

  close(id: string): void {
    this.dialogs.delete(id);
    if (![...this.dialogs.values()].some(({ holds }) => holds)) this.deps.turn()?.clock.resume();
    this.deps.publish({ type: 'extension_ui_closed', id });
  }

  private validateAnswer(dialog: Dialog, input: Data): Data {
    if (input.cancelled === true) return { cancelled: true };
    const { method, options, questions, always } = dialog.event;
    if (method === 'confirm' && typeof input.confirmed === 'boolean') {
      return { confirmed: input.confirmed, ...(input.always === true && always !== undefined && { always: true }) };
    }
    if (typeof input.value === 'string' && input.value.length <= 100_000 &&
        (method === 'input' || method === 'editor' || (method === 'select' && Array.isArray(options) && options.includes(input.value)))) {
      return { value: input.value };
    }
    if (method === 'questions' && Array.isArray(input.answers) && input.answers.length === (questions as unknown[]).length &&
        input.answers.every(answer => typeof answer === 'string' && answer.trim() && answer.length <= 100_000)) {
      return { answers: input.answers };
    }
    throw failure(400, 'Input response does not match the pending request.');
  }
}
