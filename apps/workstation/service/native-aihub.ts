import { lstatSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { join } from 'node:path';
import {
  ConfigLines, DefaultProfile, defaultServer, HostSet, normalizeServer, parseConfigText, parseConfigTOML, validateConfigForDaemon,
  withConfigWriter, writeConfigAtomic,
} from '@polyforge/pf-core/config';
import { cellDir, checkLayout } from '@polyforge/pf-core/layout';
import { record } from './http.ts';
import { readSmallFile } from './state-file.ts';

const builtin = new URL(defaultServer);
builtin.hostname = '127.0.0.1';
const builtinServer = builtin.origin;

function firstInstall(state: string, version: string): string | undefined {
  const file = readSmallFile(join(state, 'host', 'host-op.json'), 64 * 1024);
  if (file.kind !== 'file' || file.changed || file.stat.uid !== BigInt(process.getuid!()) || (file.stat.mode & 0o077n) !== 0n) return;
  try {
    const op = record(JSON.parse(file.bytes.toString('utf8')));
    if (op?.v === 1 && op.kind === 'install' && op.from === undefined && op.snapshot === undefined &&
        op.touched === true && op.to === version && (op.phase === 'running' || op.phase === 'stuck') &&
        (op.step === 'start' || op.step === 'publish' || op.step === 'verify' || op.step === 'commit') &&
        typeof op.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(op.id)) return op.id;
  } catch { /* unrecognized operation cannot authorize initial binding */ }
}

function availableConfig(path: string, dataDir: string): { text: string; hasServer: boolean } | undefined {
  // Existing Cell state may belong to another identity, including one the owner has unbound.
  if (lstatSync(cellDir(dataDir, DefaultProfile), { throwIfNoEntry: false })) return;
  checkLayout(dataDir);
  const file = readSmallFile(path, 1024 * 1024);
  if (file.kind !== 'missing' && (file.kind !== 'file' || file.changed)) throw new Error();
  const text = file.kind === 'file' ? new TextDecoder('utf-8', { fatal: true }).decode(file.bytes) : '';
  const { flat } = parseConfigTOML(path, text);
  const server = flat.get('server');
  if (flat.has('api_key') || flat.has('user_id') || (server !== undefined && server !== builtinServer && server !== `${builtinServer}/`)) return;
  // The normal atomic writer preserves an existing file's permissions.
  if (file.kind === 'file' && ((file.stat.mode & 0o077n) !== 0n || file.stat.uid !== BigInt(process.getuid!()))) throw new Error();
  const config = parseConfigText(path, text);
  validateConfigForDaemon(config);
  if (HostSet.loadNamed(path, config).parties().named.some(cell => {
    const server = normalizeServer(cell.server);
    return server === builtinServer || server === defaultServer;
  })) return;
  return { text, hasServer: server !== undefined };
}

function initialKey(path: string): string | undefined {
  const file = readSmallFile(path, 49);
  if (file.kind !== 'file' || file.changed || file.stat.uid !== BigInt(process.getuid!()) || (file.stat.mode & 0o777n) !== 0o600n) return;
  const key = file.bytes.toString('utf8').replace(/\n$/, '');
  return /^[a-f0-9]{48}$/.test(key) ? key : undefined;
}

async function verifyInitialKey(key: string, signal: AbortSignal): Promise<string | undefined> {
  const agent = new Agent();
  return new Promise<string | undefined>(resolve => {
    // The credential goes only to the built-in listener, without proxy, redirect, or configured URL.
    const req = request(new URL('/api/v1/me', builtin), {
      headers: { authorization: `Bearer ${key}` }, agent, signal }, res => {
      if (res.statusCode !== 200) { res.destroy(); resolve(undefined); return; }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        if (body.length + chunk.length > 4096) { res.destroy(); resolve(undefined); }
        else body += chunk;
      });
      res.on('error', () => resolve(undefined));
      res.on('close', () => resolve(undefined));
      res.on('end', () => {
        try {
          const me = record(JSON.parse(body));
          if (me?.user_type === 'human' && me.role === 'writer' && !Object.hasOwn(me, 'project_scope') &&
              typeof me.id === 'string' && /^usr_[a-zA-Z0-9]{1,64}$/.test(me.id)) return resolve(me.id);
        } catch { /* unrecognized reply */ }
        resolve(undefined);
      });
    });
    req.on('error', () => resolve(undefined));
    req.end();
  }).catch(() => undefined).finally(() => agent.destroy());
}

// Process startup only; there is no callable HTTP, socket or step-agent entry point.
export async function bindNativeAihub(state: string, version: string, path: string, dataDir: string, signal: AbortSignal): Promise<void> {
  const install = firstInstall(state, version);
  if (!install) return;
  const keyPath = join(state, 'aihub', 'hostop-init.key');
  try { if (availableConfig(path, dataDir) === undefined) return; }
  catch { throw new Error('Cannot prepare the default Cell configuration for initial AIHub binding; check its contents and permissions.'); }
  const key = initialKey(keyPath);
  if (!key) throw new Error('Native AIHub initialization requires a private hostop-init.key.');
  const user = await verifyInitialKey(key, AbortSignal.any([signal, AbortSignal.timeout(2000)]));
  if (!user) throw new Error('Native AIHub did not verify the initial Cell credential.');
  try {
    // Recheck eligibility under pf's config lock; no network request holds the lock.
    await withConfigWriter(path, () => {
      signal.throwIfAborted();
      if (firstInstall(state, version) !== install) throw new Error('Install ended before binding.');
      const config = availableConfig(path, dataDir);
      if (!config) return;
      if (key !== initialKey(keyPath)) throw new Error('Initial credential changed during verification.');
      const lines = new ConfigLines(config.text);
      if (!config.hasServer) lines.setFlat('server', builtinServer);
      lines.setFlat('api_key', key);
      lines.setFlat('user_id', user);
      const next = lines.toString();
      validateConfigForDaemon(parseConfigText(path, next));
      writeConfigAtomic(path, next);
    });
  } catch { throw new Error('Cannot write the initial default Cell configuration.'); }
}
