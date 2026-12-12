import { spawn } from 'node:child_process';
import { claudeCommands, claudeEfforts, label, modelRef, sessionCommands } from '../../../contract/src/index.ts';
import type { Catalog, CatalogModel, HarnessPicks, SessionCommand } from '../../../contract/src/index.ts';
import { record } from '../../../../apps/workstation/service/http.ts';

export function claudeOptionArgs(requested: HarnessPicks | undefined): string[] {
  return [...(requested?.model ? ['--model', requested.model.id] : []),
    ...(requested?.effort ? ['--effort', requested.effort] : [])];
}

export function claudeCatalog(value: unknown): Catalog | null {
  const rows = record(value)?.models;
  if (!Array.isArray(rows)) return null;
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const value of rows as unknown[]) {
    const row = record(value);
    const ref = modelRef({ id: row?.value }, false);
    if (!row || !ref || seen.has(ref.id)) continue;
    seen.add(ref.id);
    const levels = row.supportedEffortLevels;
    const efforts = row.supportsEffort === false ? [] : Array.isArray(levels)
      ? claudeEfforts.filter(level => levels.includes(level)) : undefined;
    models.push({ ...ref, name: label(row.displayName) ?? ref.id, resolvedModel: label(row.resolvedModel), efforts });
  }
  return { models };
}

/** The model catalog of a standalone initialize; null when Claude did not answer one. */
export function probeClaudeCatalog(executable: string, cwd: string, env: NodeJS.ProcessEnv): Promise<Catalog | null> {
  return probeClaude(executable, cwd, env, claudeCatalog);
}

/**
 * The commands a Claude session in `cwd` takes after 「/」 (its own, custom ones and skills, each with its description),
 * from a standalone initialize: Claude answers it before any message (measured on 2.1.329). Those the palette never
 * offers are left out (claudeCommands; which ones only a terminal runs is not known yet). null when it did not answer.
 */
export function probeClaudeCommands(executable: string, cwd: string, env: NodeJS.ProcessEnv): Promise<SessionCommand[] | null> {
  return probeClaude(executable, cwd, env, reply => {
    const commands = record(reply)?.commands;
    return Array.isArray(commands) ? claudeCommands(sessionCommands(commands)) : null;
  });
}

// Standalone discovery only writes initialize and uses no session persistence.
function probeClaude<T>(executable: string, cwd: string, env: NodeJS.ProcessEnv, read: (reply: unknown) => T | null): Promise<T | null> {
  return new Promise(resolve => {
    const child = spawn(executable, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--permission-prompts', 'none'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    let pending = '';
    let bytes = 0;
    let done = false;
    const id = 'workstation-catalog';
    const finish = (catalog: T | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      const kill = setTimeout(() => child.kill('SIGKILL'), 1000).unref();
      child.once('close', () => clearTimeout(kill));
      resolve(catalog);
    };
    const timer = setTimeout(() => finish(null), 5000);
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => finish(null));
    child.stdout.on('error', () => finish(null));
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (done) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) return finish(null);
      const lines = (pending + chunk).split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        let frame;
        try { frame = record(JSON.parse(line)); } catch { continue; }
        const reply = record(frame?.response);
        if (frame?.type === 'control_response' && reply?.request_id === id) {
          return finish(reply.subtype === 'success' ? read(reply.response) : null);
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'initialize' } })}\n`);
  });
}
