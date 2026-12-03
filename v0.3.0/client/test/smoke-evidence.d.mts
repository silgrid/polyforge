/** A smoke's failure evidence under evidence/<name>/ (smoke-evidence.mjs, README「失败证据」). */
export function smokeEvidence(name: string, options?: { root?: string }): {
  dir: string;
  log(line: string): void;
  watchPage<P>(page: P, label?: string): P;
  electron(playwrightElectron: any): { launch(options: any): Promise<any> };
  fail(error: unknown, options?: { pages?: any[] }): Promise<string>;
};
