// claude.ts — Go: internal/polyforge/runtime/claudespawn.go claudeUserMessage and the stream-json transport flags,
// spawn.go writeClaudeUser, sendClaudeMessage, observeLifecycle and classify (claude half); V:
// apps/workstation/service/adapters/claude.ts write, configureOption, the control_response routing and lifecycle
// (polyforge#286 dev.29 HX2, F12b).
//
// Claude Code headless and interactive (`-p` + ClaudeStreamOutputArgs + ClaudeStreamInputArgs): stdin carries one
// stream-json user message per line, whose `uuid` claude echoes in its `command_lifecycle` records (queued, started,
// completed); `control_request` / `control_response` carry the host protocol both ways. Every stdout record goes to
// the sink first (decodeClaude; a blank line is skipped), then the frames read what is theirs from record.raw: the
// lifecycle of their message ids, the control_response to their request ids, and the turn boundary (system/init …
// result) behind turnRunning.

import { randomUUID } from 'node:crypto';
import type { Delivery } from '@polyforge/pf-engine/spawn';
import { decodeClaude, type ClaudeRecord, type Frame } from '../parse/index.ts';
import { attachStdio, type HarnessProcess, type Stdio, type StdioOptions } from './process.ts';
import { abortText, object } from './wait.ts';

/** The output half of claude's stream-json transport (Go order, after -p and the isolation flags). */
export const ClaudeStreamOutputArgs: readonly string[] = ['--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
/** The input half: user messages on stdin, the process resident across turns. */
export const ClaudeStreamInputArgs: readonly string[] = ['--input-format', 'stream-json'];

/** The command_lifecycle state that ends a message's life in claude (the other two are the Disposition words). */
export const ClaudeLifecycleCompleted = 'completed';

// spawn.DispositionStarted / DispositionQueued, spelled here: harness takes only types from pf-engine (pf-engine
// depends on harness at run time). The type ties them to the frozen constants.
const DispositionStarted: typeof import('@polyforge/pf-engine/spawn').DispositionStarted = 'started';
const DispositionQueued: typeof import('@polyforge/pf-engine/spawn').DispositionQueued = 'queued';

/**
 * One stream-json user message line (no newline): `{"type":"user","uuid":<id>,"message":{"role":"user",
 * "content":<content>}}` — content a string, or content blocks (a prompt with images).
 */
export function claudeUserMessage(id: string, content: string | readonly unknown[]): string {
  return JSON.stringify({ type: 'user', uuid: id, message: { role: 'user', content } });
}

/** A control request claude answered with an error. */
export class ClaudeControlError extends Error {
  readonly requestID: string;
  /** The control_response's `response` object. */
  readonly response: Frame;

  /** The message is claude's error text (cut at 2000 characters), else "Claude refused the control request". */
  constructor(requestID: string, response: Frame) {
    super(typeof response.error === 'string' && response.error ? response.error.slice(0, 2000) : 'Claude refused the control request');
    this.name = 'ClaudeControlError';
    this.requestID = requestID;
    this.response = response;
  }
}

/** The frames of a resident claude stream-json process. */
export interface ClaudeFrames extends Stdio {
  /** Writes one user message nobody awaits (the step's initial prompt, Go `pf-init-<spawn_n>`). */
  send(id: string, content: string | readonly unknown[]): Promise<void>;
  /**
   * One message into the resident process (spawn.Messenger, Go sendClaudeMessage), waiting, bounded by signal, for
   * claude's acknowledgement of id: `started` is started; `queued` while a turn runs (read at the record's place in
   * the stream) is queued at once, else the wait goes on for `started` and signal's end still answers queued; a lone
   * `completed` (a uuid the session already holds) rejects ("runtime: harness dropped message <id>: …"); no
   * acknowledgement before signal ends or the process exits rejects ("runtime: harness message <id> unacknowledged:
   * <reason>", "runtime: harness exited before acknowledging message <id>").
   */
  steer(signal: AbortSignal, id: string, text: string): Promise<Delivery>;
  /**
   * Writes a control_request ({"type":"control_request","request_id","request"}) and waits, bounded by signal, for
   * the control_response naming requestID (a fresh UUID when absent): resolves its `response.response` object on
   * success, rejects with ClaudeControlError on an error, and as steer does when the wait ends otherwise.
   */
  control(signal: AbortSignal, request: Frame, requestID?: string): Promise<Frame>;
  /** Writes one record as it is (a control_response to claude's own control_request). */
  write(frame: Frame): Promise<void>;
  /** spawn.TurnReporter: between a system/init and the turn's result. */
  turnRunning(): boolean;
}

/** Attaches the claude stream-json frames to proc; sink receives every non-blank stdout record. */
export function attachClaude(proc: HarnessProcess, sink: (record: ClaudeRecord, line: string) => void, o: StdioOptions = {}): ClaudeFrames {
  const log = o.log ?? ((text: string) => void process.stderr.write(text + '\n'));
  // our message ids awaiting claude's acknowledgement: the state, and whether a turn ran at the record's place
  const messages = new Map<string, (state: string, running: boolean) => void>();
  // our control requests awaiting their control_response
  const controls = new Map<string, (response: Frame) => void>();
  let running = false;

  const stdio = attachStdio(proc, line => {
    const record = decodeClaude(line);
    if (record === null) return;
    sink(record, line);
    classify(record);
  }, { ...o, log });

  // Go classify (claude half) and V's control_response routing; everything else is the sink's.
  function classify(record: ClaudeRecord): void {
    switch (record.type) {
      case 'command_lifecycle': {
        const { command_uuid: id, state } = record.raw;
        if (typeof id !== 'string' || id === '' || typeof state !== 'string' || state === '') return;
        messages.get(id)?.(state, running);
        return;
      }
      case 'control_response': {
        const response = object(record.raw.response);
        const id = response.request_id;
        if (typeof id === 'string') controls.get(id)?.(response);
        return;
      }
      case 'system':
        if (record.subtype === 'init') running = true;
        return;
      case 'result':
        running = false;
    }
  }

  function steer(signal: AbortSignal, id: string, text: string): Promise<Delivery> {
    if (stdio.done()) return Promise.reject(new Error(`runtime: harness process ${stdio.pid()} is gone`));
    const { promise, resolve, reject } = Promise.withResolvers<Delivery>();
    let queued = false;
    let finished = false;
    const finish = (fn: () => void) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', aborted);
      messages.delete(id);
      fn();
    };
    const delivered = (disposition: string) => resolve({ commandID: id, disposition });
    const aborted = () => finish(() => queued ? delivered(DispositionQueued)
      : reject(new Error(`runtime: harness message ${id} unacknowledged: ${abortText(signal)}`)));
    messages.set(id, (state, turnRunning) => {
      if (state !== DispositionQueued) {
        finish(() => state === ClaudeLifecycleCompleted && !queued
          ? reject(new Error(`runtime: harness dropped message ${id}: claude completed it without queuing or starting it (a uuid its session already holds?)`))
          : delivered(DispositionStarted));
        return;
      }
      queued = true;
      if (turnRunning) finish(() => delivered(DispositionQueued));
    });
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
    void stdio.exited.then(() => finish(() => queued ? delivered(DispositionQueued)
      : reject(new Error(`runtime: harness exited before acknowledging message ${id}`))));
    if (!finished) stdio.writeLine(claudeUserMessage(id, text)).catch(err => finish(() => reject(err)));
    return promise;
  }

  function control(signal: AbortSignal, request: Frame, requestID: string = randomUUID()): Promise<Frame> {
    const { promise, resolve, reject } = Promise.withResolvers<Frame>();
    let finished = false;
    const finish = (fn: () => void) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', aborted);
      controls.delete(requestID);
      fn();
    };
    const aborted = () => finish(() => reject(new Error(`runtime: harness control request ${requestID} unanswered: ${abortText(signal)}`)));
    controls.set(requestID, response => finish(() => response.subtype === 'success'
      ? resolve(object(response.response))
      : reject(new ClaudeControlError(requestID, response))));
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
    void stdio.exited.then(() => finish(() => reject(new Error(`runtime: harness exited before answering control request ${requestID}`))));
    if (!finished) {
      stdio.writeLine(JSON.stringify({ type: 'control_request', request_id: requestID, request })).catch(err => finish(() => reject(err)));
    }
    return promise;
  }

  return {
    ...stdio,
    send: (id, content) => stdio.writeLine(claudeUserMessage(id, content)),
    steer,
    control,
    write: frame => stdio.writeLine(JSON.stringify(frame)),
    turnRunning: () => running,
  };
}
