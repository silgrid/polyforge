// `pi --mode rpc`: one JSON command per line on stdin; a `response` record on stdout repeats a command's id and type
// and says whether pi took it. Every record reaches the sink before it settles a command.

import { decodePi, type Frame, type PiRecord } from '../parse/index.ts';
import { attachRecords, stderrLog, type HarnessProcess, type Stdio, type StdioOptions } from './process.ts';
import { abortText } from './wait.ts';

/** An absent id is assigned: "1", "2", … */
export interface PiCommand {
  type: string;
  id?: string;
  [field: string]: unknown;
}

/** success is not true, or the response names another command. */
export class PiCommandError extends Error {
  readonly id: string;
  readonly command: string;
  readonly response: Frame;

  constructor(id: string, command: string, response: Frame) {
    super(typeof response.error === 'string' ? response.error.slice(0, 2000) : 'Invalid Pi RPC response');
    this.name = 'PiCommandError';
    this.id = id;
    this.command = command;
    this.response = response;
  }
}

export interface PiFrames extends Stdio {
  /** For a command nobody awaits: a response refusing it is logged. Settles once written. */
  send(command: PiCommand): Promise<void>;
  /**
   * Resolves when pi took the command; PiCommandError when it refused. onResponse runs at the response's place in the
   * stream, before any later record reaches the sink.
   */
  request(signal: AbortSignal, command: PiCommand, onResponse?: (response: Frame) => void): Promise<Frame>;
  write(frame: Frame): Promise<void>;
}

/** In `pending`, null stands for a command nobody awaits. */
interface Waiter {
  command: string;
  settle: (response: Frame) => void;
}

/** sink receives every non-blank stdout record. */
export function attachPi(proc: HarnessProcess, sink: (record: PiRecord, line: string) => void, o: StdioOptions = {}): PiFrames {
  const log = o.log ?? stderrLog;
  const pending = new Map<string, Waiter | null>();
  let sequence = 0;

  const stdio = attachRecords(proc, decodePi, (record, line) => {
    sink(record, line);
    classify(record);
  }, { ...o, log });

  function classify(record: PiRecord): void {
    if (record.type !== 'response') return;
    const id = record.raw.id;
    if (typeof id !== 'string' || id === '' || !pending.has(id)) return;
    const waiter = pending.get(id)!;
    pending.delete(id);
    if (waiter) waiter.settle(record.raw);
    else if (record.raw.success !== true) log(`runtime: harness command ${id} failed: ${typeof record.raw.error === 'string' ? record.raw.error : ''}`);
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

  return {
    ...stdio,
    send,
    request,
    write: frame => stdio.writeLine(JSON.stringify(frame)),
  };
}
