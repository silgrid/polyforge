/** Playwright reporter writing console.log, fixture-server.log and failure-index.json (failure-evidence-reporter.mjs). */
export default class FailureEvidence {
  constructor(options?: { fixtureLogs?: string[] });
  fixtureLog(result?: { parallelIndex?: number }): string | undefined;
  // The reporter hooks take Playwright's objects; the unit test passes the fields they read.
  onBegin(config: any): void;
  onTestBegin(test: any, result?: any): void;
  onTestEnd(test: any, result: any): void;
  onEnd(): void;
  printsToStdio(): boolean;
}
export function readZip(buffer: Buffer, keep?: (name: string) => boolean): Map<string, Buffer>;
export function traceConsole(zip: Buffer): string[];
