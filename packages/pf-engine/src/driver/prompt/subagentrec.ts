// subagentrec.ts — Go: internal/polyforge/driver/subagentrec.go (polyforge#286 dev.29 D2b): a pi step's subagent
// conversations, recorded into the capsule while they run. pi's subagent tool streams each child's whole
// conversation on the step's stdout (tool_execution_update partialResult.details.results[i].messages, the final one
// on tool_execution_end); the recorder hangs on the same record tap and keeps each child as a pi-shaped transcript
// beside the conversation's capsule transcript (capsule subagentDir):
//
//   session/<stem>/subagents/<tool call id>-<i>.jsonl      one {"type":"message","timestamp",message} per message
//   session/<stem>/subagents/<tool call id>-<i>.meta.json  {agentType, description, toolUseId, index, finished,
//                                                          exitCode?, isError?, timedOut?, timeoutSeconds?}
//
// feed is synchronous and cheap (it runs on the stdout reader): the file writes it decides are queued in arrival
// order and run asynchronously; flush() settles once every queued write has run (tests, and a caller that must see
// the files).

import type { GoRawJSON } from '@polyforge/pf-core/contract';

/** Go: piSubagentRecorder — records one pi dispatch's subagent conversations. */
export class PiSubagentRecorder {
  readonly capsuleDir: string;
  /** the conversation's capsule transcript */
  readonly transcript: string;

  constructor(capsuleDir: string, transcript: string) {
    this.capsuleDir = capsuleDir;
    this.transcript = transcript;
    throw new Error('unimplemented: PiSubagentRecorder');
  }

  /** Go: Feed — takes one stdout record of the dispatch. */
  feed(line: string): void {
    void line;
    throw new Error('unimplemented: PiSubagentRecorder.feed');
  }

  /** Settles once every write queued by feed so far has run (TS-only: Go's Feed writes inline). */
  flush(): Promise<void> {
    throw new Error('unimplemented: PiSubagentRecorder.flush');
  }
}

/** Go: newPiSubagentRecorder. */
export function newPiSubagentRecorder(capsuleDir: string, transcript: string): PiSubagentRecorder {
  return new PiSubagentRecorder(capsuleDir, transcript);
}

/**
 * Go: piMessageRecord — one child message wrapped as a pi session message record
 * ({"type":"message","timestamp"?,"message"}), its integer epoch-ms timestamp as the record's ISO time.
 */
export function piMessageRecord(raw: GoRawJSON): string {
  void raw;
  throw new Error('unimplemented: piMessageRecord');
}

/**
 * Go: subagentFileStem — one child's file stem: the tool call id with every rune outside [A-Za-z0-9_-] replaced by
 * '_' and cut at 64 runes (plus "_" and 8 hex of the id's sha256 when either changed it), then "-<index>".
 */
export function subagentFileStem(callID: string, index: number): string {
  void callID, index;
  throw new Error('unimplemented: subagentFileStem');
}
