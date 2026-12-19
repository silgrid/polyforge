// Generic Agent Client Protocol adapter: initialize negotiation, session/new or session/resume, protocol
// session id persistence under the session's stateDir. It carries no vendor policy and is assembled only by a
// caller that injects its command, such as a test.

import { spawn } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { attachAcp, type AcpError, type AcpFrames, type AcpMessage, type AcpResponse } from '../frame/index.ts';
import { allowAll } from '../access/index.ts';
import type { Adapter, ImageAttachment, Runtime, RuntimeInput } from './types.ts';

export const acpStateName = 'acp-session.json';
const maxFrame = 32 * 1024 * 1024;
const defaultHandshakeMs = 10_000;
const defaultOptionMs = 5_000;

export interface AcpAdapterOptions {
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
  handshakeTimeoutMs?: number;
  optionTimeoutMs?: number;
}

export type SelectAcp = () => string | undefined | Promise<string | undefined>;

interface Mapping {
  sessionId: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

async function readMapping(stateDir: string): Promise<Mapping | null> {
  const path = join(stateDir, acpStateName);
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`ACP state could not be read: ${messageOf(error)}`);
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('ACP state is not valid JSON; refusing to create a new session'); }
  if (!isRecord(value) || typeof value.sessionId !== 'string' || !value.sessionId.trim()) {
    throw new Error('ACP state mapping has no session id; refusing to create a new session');
  }
  return { sessionId: value.sessionId };
}

async function saveMapping(stateDir: string, sessionId: string): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, acpStateName);
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, JSON.stringify({ version: 1, sessionId }), { mode: 0o600 });
  await rename(temporary, path);
}

function failure(method: string, error: AcpError): Error {
  return new Error(`ACP ${method} failed (${error.code}): ${error.message}`);
}

function resultObject(method: string, response: AcpResponse): Record<string, unknown> {
  if (response.error) throw failure(method, response.error);
  if (!isRecord(response.result)) throw new Error(`ACP ${method} returned an invalid result`);
  return response.result;
}

function sessionDetails(reply: Record<string, unknown>): { modelId?: string; modeId?: string } {
  const models = isRecord(reply.models) ? reply.models : {};
  const modes = isRecord(reply.modes) ? reply.modes : {};
  const modelId = typeof models.currentModelId === 'string' && models.currentModelId ? models.currentModelId : undefined;
  const modeId = typeof modes.currentModeId === 'string' && modes.currentModeId ? modes.currentModeId : undefined;
  return { ...(modelId ? { modelId } : {}), ...(modeId ? { modeId } : {}) };
}

async function start(input: RuntimeInput, select: SelectAcp, options: AcpAdapterOptions): Promise<Runtime> {
  const mapping = await readMapping(input.stateDir);
  const command = await select();
  if (!command) throw new Error('ACP executable not found.');
  const env = { ...process.env, ...options.env, ...input.env };
  const child = spawn(command, [...(options.args ?? [])], { cwd: input.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const spawned = new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  let started = false;
  let closing = false;
  let exited = false;
  let failureText: Error | undefined;
  let sessionId = '';
  let modelId: string | undefined;
  let modeId: string | undefined;
  let turn: { token?: string; cancelled: boolean } | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let frames: AcpFrames;

  function clearTimers(): void {
    if (stopTimer) clearTimeout(stopTimer);
    if (killTimer) clearTimeout(killTimer);
    stopTimer = undefined;
    killTimer = undefined;
  }

  function exitReported(info: { code: number; signal: string; stderrTail: string }): void {
    if (exited) return;
    exited = true;
    clearTimers();
    const active = turn !== undefined;
    turn = undefined;
    const error = failureText ?? (!closing && (info.code !== 0 || active) ? new Error(`ACP exited (${info.signal || info.code})`) : undefined);
    if (started) input.onExit(error, input.dispatch ? info.stderrTail : undefined);
  }

  frames = attachAcp(child, (message: AcpMessage, line: string) => {
    if (closing || exited) return;
    input.onRecord?.(line);
    if (message.kind === 'request') {
      void frames.fail(message.id, { code: -32601, message: `Method not found: ${message.method}` })
        .catch(error => { if (!closing && !exited) fail(error); });
    }
  }, {
    maxLineBytes: maxFrame,
    log: text => console.warn(`[acp] ${text}`),
    onExit: exitReported,
    onOverlong: () => { if (!closing && !exited) fail(new Error('ACP frame exceeded workstation read limit')); },
  });

  function close(): void {
    if (closing || exited) return;
    closing = true;
    turn = undefined;
    frames.closeInput();
    stopTimer = setTimeout(() => { if (!exited) child.kill('SIGTERM'); }, 500);
    killTimer = setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 1500);
    stopTimer.unref();
    killTimer.unref();
  }

  function fail(error: unknown): void {
    failureText ??= error instanceof Error ? error : new Error(messageOf(error));
    close();
  }

  async function stopProcess(): Promise<void> {
    close();
    await frames.exited;
    clearTimers();
  }

  async function call(method: string, params: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    const response = await frames.request(method, params, { timeoutMs }).response;
    return resultObject(method, response);
  }

  try {
    await spawned;
    const init = await call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'polyforge', version: '0.0.0' },
    }, options.handshakeTimeoutMs ?? defaultHandshakeMs);
    if (init.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version: ${String(init.protocolVersion)}`);
    const capabilities = isRecord(init.agentCapabilities) ? init.agentCapabilities : {};
    const sessionCapabilities = isRecord(capabilities.sessionCapabilities) ? capabilities.sessionCapabilities : {};
    if (mapping) {
      if (sessionCapabilities.resume !== true) {
        throw new Error('ACP agent does not support session/resume; refusing to start a new session');
      }
      const resumed = await call('session/resume', {
        sessionId: mapping.sessionId, cwd: input.cwd, mcpServers: [],
      }, options.handshakeTimeoutMs ?? defaultHandshakeMs);
      if (resumed.sessionId !== undefined && (typeof resumed.sessionId !== 'string' || !resumed.sessionId)) {
        throw new Error('ACP session/resume returned an invalid session id');
      }
      sessionId = typeof resumed.sessionId === 'string' ? resumed.sessionId : mapping.sessionId;
      const details = sessionDetails(resumed);
      modelId = details.modelId;
      modeId = details.modeId;
    } else {
      const created = await call('session/new', { cwd: input.cwd, mcpServers: [] }, options.handshakeTimeoutMs ?? defaultHandshakeMs);
      if (typeof created.sessionId !== 'string' || !created.sessionId.trim()) {
        throw new Error('ACP session/new did not return a session id');
      }
      sessionId = created.sessionId;
      await saveMapping(input.stateDir, sessionId);
      const details = sessionDetails(created);
      modelId = details.modelId;
      modeId = details.modeId;
    }
  } catch (error) {
    await stopProcess();
    throw error;
  }

  started = true;

  return {
    access: () => closing || exited ? undefined : allowAll,
    permissionsBusy: () => false,
    commands: async () => closing || exited ? undefined : undefined,
    options: () => ({ ...(modelId ? { model: { id: modelId } } : {}), busy: Boolean(turn) }),
    async configure(picks) {
      if (closing || exited) throw new Error('ACP process is closed');
      if (turn) throw new Error('ACP session is busy');
      if (picks.effort !== undefined) throw new Error('ACP does not support effort selection');
      if (!picks.model) return;
      const reply = await call('session/set_model', {
        sessionId, modelId: picks.model.id,
      }, options.optionTimeoutMs ?? defaultOptionMs);
      modelId = typeof reply.modelId === 'string' && reply.modelId ? reply.modelId : picks.model.id;
    },
    async prompt(text: string, images: readonly ImageAttachment[] = [], turnId?: string) {
      if (turn) throw new Error('ACP session is busy');
      if (closing || exited) throw new Error('ACP process is closed');
      const prompt: Record<string, unknown>[] = [];
      if (text) prompt.push({ type: 'text', text });
      for (const image of images) prompt.push({ type: 'image', data: image.data, mimeType: image.mimeType });
      const current = { ...(turnId ? { token: turnId } : {}), cancelled: false };
      turn = current;
      const pending = frames.request('session/prompt', { sessionId, prompt }, {});
      void pending.response.then(
        () => { if (turn === current) turn = undefined; },
        () => { if (turn === current) turn = undefined; },
      );
      try {
        await pending.written;
      } catch (error) {
        if (turn === current) turn = undefined;
        if (!closing && !exited) fail(error);
        throw error;
      }
    },
    async abort() {
      if (!turn || closing || exited) return;
      turn.cancelled = true;
      try { await frames.notify('session/cancel', { sessionId }); }
      catch (error) { fail(error); throw error; }
    },
    async answer() {
      throw new Error('ACP permission request is no longer pending');
    },
    async close() {
      await stopProcess();
    },
  };
}

/** Builds a generic ACP adapter around `select`; the caller injects the command and any launch options. */
export function createAcpAdapter(select: SelectAcp, options: AcpAdapterOptions = {}): Adapter {
  return {
    available: async () => !!await select(),
    start: input => start(input, select, options),
  };
}
