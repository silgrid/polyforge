// Claude Code headless and interactive (`-p` + the stream-json flags): stdin carries the caller's records,
// one JSON line each (`control_request` / stream-json user messages); every stdout record goes to the sink
// first (decodeClaude; a blank line is skipped), and write puts one record back on stdin as it is.

import { decodeClaude, type ClaudeRecord, type Frame } from '../parse/index.ts';
import { attachRecords, type HarnessProcess, type Stdio, type StdioOptions } from './process.ts';

/** The frames of a resident claude stream-json process. */
export interface ClaudeFrames extends Stdio {
  /** Writes one record as it is (a control_response to claude's own control_request). */
  write(frame: Frame): Promise<void>;
}

/** Attaches the claude stream-json frames to proc; sink receives every non-blank stdout record. */
export function attachClaude(proc: HarnessProcess, sink: (record: ClaudeRecord, line: string) => void, o: StdioOptions = {}): ClaudeFrames {
  const stdio = attachRecords(proc, decodeClaude, sink, o);
  return {
    ...stdio,
    write: frame => stdio.writeLine(JSON.stringify(frame)),
  };
}
