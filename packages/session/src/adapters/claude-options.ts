import { attachClaude } from '../frame/index.ts';
import { openClaude } from '../driver.ts';
import { claudeCommands, claudeEfforts, label, modelRef, sessionCommands } from '@polyforge/contract';
import type { Catalog, CatalogModel, HarnessPicks, SessionCommand } from '@polyforge/contract';
import { object as record } from '@polyforge/contract';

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
    const ref = modelRef({ id: row?.value }, 'claude');
    if (!row || !ref || seen.has(ref.id)) continue;
    seen.add(ref.id);
    const levels = row.supportedEffortLevels;
    const efforts = row.supportsEffort === false ? [] : Array.isArray(levels)
      ? claudeEfforts.filter(level => levels.includes(level)) : undefined;
    models.push({ ...ref, name: label(row.displayName) ?? ref.id, resolvedModel: label(row.resolvedModel), efforts });
  }
  return { models };
}

/** The model catalog of a standalone initialize, started with `args` too; null when Claude did not answer one. */
export function probeClaudeCatalog(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Catalog | null> {
  return probeClaude(executable, args, cwd, env, claudeCatalog);
}

/**
 * The commands a Claude session in `cwd` takes after 「/」 (its own, custom ones and skills, each with its description),
 * from a standalone initialize: Claude answers it before any message (measured on 2.1.329). Those the palette never
 * offers are left out (claudeCommands; which ones only a terminal runs is not known yet). null when it did not answer.
 */
export function probeClaudeCommands(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<SessionCommand[] | null> {
  return probeClaude(executable, args, cwd, env, reply => {
    const commands = record(reply)?.commands;
    return Array.isArray(commands) ? claudeCommands(sessionCommands(commands)) : null;
  });
}

// Standalone discovery only writes initialize and uses no session persistence.
function probeClaude<T>(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, read: (reply: unknown) => T | null): Promise<T | null> {
  return new Promise(resolve => {
    const child = openClaude(executable, ['--no-session-persistence', '--permission-prompts', 'none', ...args], cwd, env, true);
    let bytes = 0;
    let done = false;
    const id = 'workstation-catalog';
    const finish = (catalog: T | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      frames.closeInput();
      const kill = setTimeout(() => child.kill('SIGKILL'), 1000).unref();
      child.once('close', () => clearTimeout(kill));
      resolve(catalog);
    };
    const timer = setTimeout(() => finish(null), 5000);
    const bound = 1024 * 1024;
    const frames = attachClaude(child, ({ raw }, line) => {
      if (done) return;
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > bound) return finish(null);
      const reply = record(raw.response);
      if (raw.type === 'control_response' && reply?.request_id === id) {
        finish(reply.subtype === 'success' ? read(reply.response) : null);
      }
    }, { maxLineBytes: bound, onOverlong: () => finish(null), onExit: () => finish(null) });
    void frames.write({ type: 'control_request', request_id: id, request: { subtype: 'initialize' } }).catch(() => finish(null));
  });
}
