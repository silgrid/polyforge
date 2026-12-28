import { attachClaude } from '../frame/index.ts';
import { openClaude } from '../driver.ts';
import { signalGroup } from '@polyforge/kernel';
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

export function probeClaudeCatalog(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Catalog | null> {
  return probeClaude(executable, args, cwd, env, claudeCatalog);
}

export function probeClaudeCommands(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<SessionCommand[] | null> {
  return probeClaude(executable, args, cwd, env, reply => {
    const commands = record(reply)?.commands;
    return Array.isArray(commands) ? claudeCommands(sessionCommands(commands)) : null;
  });
}

export function probeClaudeMcp(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<unknown[] | null> {
  return probeClaude(executable, args, cwd, env, reply => {
    const servers = record(reply)?.mcpServers;
    if (!Array.isArray(servers)) return null;
    return servers.some(server => record(server)?.status === 'pending') ? undefined : servers;
  }, 'mcp_status', timeoutMs);
}

/** `read` answers undefined to have the question put again a second later. */
function probeClaude<T>(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, read: (reply: unknown) => T | null | undefined,
  subtype = 'initialize', timeoutMs = 5000): Promise<T | null> {
  return new Promise(resolve => {
    // Claude Code leaves behind an MCP server that outlives its stdin, so this question runs in a group of its own.
    const grouped = subtype === 'mcp_status';
    const child = openClaude(executable, ['--no-session-persistence', '--permission-prompts', 'none', ...args], cwd, env, !grouped);
    let bytes = 0;
    let done = false;
    const id = 'workstation-catalog';
    const finish = (catalog: T | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      frames.closeInput();
      const kill = setTimeout(() => grouped ? signalGroup(child, 'SIGKILL', true) : child.kill('SIGKILL'), 1000).unref();
      if (!grouped) child.once('close', () => clearTimeout(kill));
      resolve(catalog);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const bound = 1024 * 1024;
    const frames = attachClaude(child, ({ raw }, line) => {
      if (done) return;
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > bound) return finish(null);
      const reply = record(raw.response);
      if (raw.type === 'control_response' && reply?.request_id === id) {
        const answer = reply.subtype === 'success' ? read(reply.response) : null;
        if (answer !== undefined) return finish(answer);
        bytes = 0;
        setTimeout(ask, 1000);
      }
    }, { maxLineBytes: bound, onOverlong: () => finish(null), onExit: () => finish(null) });
    const ask = () => { if (!done) void frames.write({ type: 'control_request', request_id: id, request: { subtype } }).catch(() => finish(null)); };
    ask();
  });
}
