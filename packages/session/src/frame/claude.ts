// Claude Code's stream-json, headless and interactive: one JSON record per line each way.

import { decodeClaude, type ClaudeRecord, type Frame } from '../parse/index.ts';
import { attachRecords, type HarnessProcess, type Stdio, type StdioOptions } from './process.ts';

export interface ClaudeFrames extends Stdio {
  write(frame: Frame): Promise<void>;
}

/** sink receives every non-blank stdout record. */
export function attachClaude(proc: HarnessProcess, sink: (record: ClaudeRecord, line: string) => void, o: StdioOptions = {}): ClaudeFrames {
  const stdio = attachRecords(proc, decodeClaude, sink, o);
  return {
    ...stdio,
    write: frame => stdio.writeLine(JSON.stringify(frame)),
  };
}
