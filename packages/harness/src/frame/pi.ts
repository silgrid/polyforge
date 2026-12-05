// pi.ts — Go: internal/polyforge/runtime/spawn.go piCommand, writeCommand, sendCommand, SendMessage, classify
// (pi half), observeResponse; V: apps/workstation/service/adapters/pi.ts PiRuntime request/write/read/receive
// (polyforge#286 dev.29 HX2, F12b).
//
// `pi --mode rpc` (PiRpcArgs): stdin carries one JSON command per line ({"id","type",…}); stdout is the record
// stream, whose `response` records repeat a command's id and type and say whether pi took it. Every stdout record
// goes to the sink first (decodePi; a blank line is skipped), then the frames read what is theirs from record.raw:
// the response to one of their ids, and the run boundary (agent_start … agent_settled) behind turnRunning.

import type { Delivery } from '@polyforge/pf-engine/spawn';
import { decodePi, type Frame, type PiRecord } from '../parse/index.ts';
import { attachStdio, type HarnessProcess, type Stdio, type StdioOptions } from './process.ts';
import { abortText, object } from './wait.ts';

/** The argv that selects pi's RPC protocol (the station's steps and the workstation's sessions alike). */
export const PiRpcArgs: readonly string[] = ['--mode', 'rpc'];

/** One stdin command: its type, an id (assigned when absent: "1", "2", …) and its own fields. */
export interface PiCommand {
  type: string;
  id?: string;
  [field: string]: unknown;
}

/** A command pi refused (success is not true, or the response names another command). */
export class PiCommandError extends Error {
  readonly id: string;
  readonly command: string;
  /** The response record. */
  readonly response: Frame;

  /** The message is pi's error text (cut at 2000 characters), else "Invalid Pi RPC response" (V). */
  constructor(id: string, command: string, response: Frame) {
    super(typeof response.error === 'string' ? response.error.slice(0, 2000) : 'Invalid Pi RPC response');
    this.name = 'PiCommandError';
    this.id = id;
    this.command = command;
    this.response = response;
  }
}

/** The frames of a resident pi RPC process. */
export interface PiFrames extends Stdio {
  /**
   * Writes a command nobody awaits (the step's initial prompt, Go `pf-init`): a response refusing it is logged.
   * Settles once written (the Stdio.writeLine rejections).
   */
  send(command: PiCommand): Promise<void>;
  /**
   * Writes a command and waits for its response, bounded by signal; resolves the response record when pi took the
   * command, rejects with PiCommandError when it refused it, and with an Error when the write failed, signal ended
   * the wait ("runtime: harness command <id> unanswered: <reason>") or the process exited first ("runtime: harness
   * exited before answering command <id>"). onResponse runs at the response's place in the stream, before any later
   * record reaches the sink.
   */
  request(signal: AbortSignal, command: PiCommand, onResponse?: (response: Frame) => void): Promise<Frame>;
  /**
   * One message into the resident process (spawn.Messenger, Go SendMessage): a `prompt` with streamingBehavior
   * "steer", so pi decides atomically — idle it starts a run (started), mid-run it queues a steering message
   * (queued), an input handler may consume it (handled). Rejects when the process is gone ("runtime: harness process
   * <pid> is gone"), pi refused it ("runtime: harness refused message <id>: <error>") or as request does.
   */
  steer(signal: AbortSignal, id: string, text: string): Promise<Delivery>;
  /** Writes one record as it is (an extension_ui_response). */
  write(frame: Frame): Promise<void>;
  /** spawn.TurnReporter: between agent_start and agent_settled. */
  turnRunning(): boolean;
}

/** One command in flight: a waiter, or null for a command nobody awaits (its refusal is logged). */
interface Waiter {
  command: string;
  settle: (response: Frame) => void;
}

/** Attaches the pi RPC frames to proc; sink receives every non-blank stdout record. */
export function attachPi(proc: HarnessProcess, sink: (record: PiRecord, line: string) => void, o: StdioOptions = {}): PiFrames {
  const log = o.log ?? ((text: string) => void process.stderr.write(text + '\n'));
  const pending = new Map<string, Waiter | null>();
  let sequence = 0;
  let running = false;

  const stdio = attachStdio(proc, line => {
    const record = decodePi(line);
    if (record === null) return;
    sink(record, line);
    classify(record);
  }, { ...o, log });

  // Go classify (pi half): the response to one of our ids, the run boundary; everything else is the sink's.
  function classify(record: PiRecord): void {
    switch (record.type) {
      case 'response': {
        const id = record.raw.id;
        if (typeof id !== 'string' || id === '' || !pending.has(id)) return;
        const waiter = pending.get(id)!;
        pending.delete(id);
        if (waiter) waiter.settle(record.raw);
        else if (record.raw.success !== true) log(`runtime: harness command ${id} failed: ${typeof record.raw.error === 'string' ? record.raw.error : ''}`);
        return;
      }
      case 'agent_start':
        running = true;
        return;
      case 'agent_settled':
        running = false;
    }
  }

  function line(command: PiCommand): [id: string, text: string] {
    const { type, id: given, ...fields } = command;
    const id = given ?? String(++sequence);
    return [id, JSON.stringify({ id, type, ...fields })];
  }

  async function send(command: PiCommand): Promise<void> {
    const [id, text] = line(command);
    if (!pending.has(id)) pending.set(id, null);
    try {
      await stdio.writeLine(text);
    } catch (err) {
      pending.delete(id);
      throw err;
    }
  }

  function request(signal: AbortSignal, command: PiCommand, onResponse?: (response: Frame) => void): Promise<Frame> {
    const [id, text] = line(command);
    const { promise, resolve, reject } = Promise.withResolvers<Frame>();
    let finished = false;
    const finish = (fn: () => void) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', aborted);
      pending.delete(id);
      fn();
    };
    const aborted = () => finish(() => reject(new Error(`runtime: harness command ${id} unanswered: ${abortText(signal)}`)));
    pending.set(id, {
      command: command.type,
      settle: response => finish(() => {
        if (response.success !== true || response.command !== command.type) {
          reject(new PiCommandError(id, command.type, response));
          return;
        }
        try {
          onResponse?.(response);
        } catch (err) {
          log(`harness: a response consumer failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        resolve(response);
      }),
    });
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
    // the exit is reported after the stdout reader caught up: a response that landed before it was handed over
    void stdio.exited.then(() => finish(() => reject(new Error(`runtime: harness exited before answering command ${id}`))));
    if (!finished) stdio.writeLine(text).catch(err => finish(() => reject(err)));
    return promise;
  }

  async function steer(signal: AbortSignal, id: string, text: string): Promise<Delivery> {
    if (stdio.done()) throw new Error(`runtime: harness process ${stdio.pid()} is gone`);
    let response: Frame;
    try {
      response = await request(signal, { id, type: 'prompt', message: text, streamingBehavior: 'steer' });
    } catch (err) {
      if (err instanceof PiCommandError) throw new Error(`runtime: harness refused message ${id}: ${typeof err.response.error === 'string' ? err.response.error : ''}`);
      throw err;
    }
    const data = object(response.data);
    return { commandID: id, disposition: typeof data.disposition === 'string' ? data.disposition : '' };
  }

  return {
    ...stdio,
    send,
    request,
    steer,
    write: frame => stdio.writeLine(JSON.stringify(frame)),
    turnRunning: () => running,
  };
}
