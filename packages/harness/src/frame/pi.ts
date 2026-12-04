// pi.ts — Go: internal/polyforge/runtime/spawn.go piCommand, writeCommand, sendCommand, SendMessage, classify
// (pi half), observeResponse; V: apps/workstation/service/adapters/pi.ts PiRuntime request/write/read/receive
// (polyforge#286 dev.29 HX2, F12b).
//
// `pi --mode rpc` (PiRpcArgs): stdin carries one JSON command per line ({"id","type",…}); stdout is the record
// stream, whose `response` records repeat a command's id and type and say whether pi took it. Every stdout record
// goes to the sink first (decodePi; a blank line is skipped), then the frames read what is theirs from record.raw:
// the response to one of their ids, and the run boundary (agent_start … agent_settled) behind turnRunning.

import type { Delivery } from '@polyforge/pf-engine/spawn';
import type { Frame, PiRecord } from '../parse/index.ts';
import type { HarnessProcess, Stdio, StdioOptions } from './process.ts';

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

/** Attaches the pi RPC frames to proc; sink receives every non-blank stdout record. */
export function attachPi(proc: HarnessProcess, sink: (record: PiRecord, line: string) => void, o: StdioOptions = {}): PiFrames {
  void proc;
  void sink;
  void o;
  throw new Error('unimplemented: attachPi');
}
