// cell.ts — the Cell lifecycle ops of this Host (polyforge#286 dev.29 C4;
// Go: internal/polyforge/cli/verbs_cell.go). O-a (owner 12-04): the
// lifecycle actions (add, update, repair, rotate-key, set-server, remove, cleanup) have
// no CLI verb any more — these ops are what the station's cells module (F1)
// and its built-in AIHub key binding call, with the same checks, writes and
// Host requests the Go verbs made. `pf cell list`, the read-only registry,
// stays a CLI verb.
//
// ctx.engine must be the Host face of the station: no Cell stamp
// (X-PF-Profile) — the /profiles routes are Host routes. The Cell files
// live next to the Host file: dirname(DefaultConfigPath()) resolved from
// ctx.env ($XDG_CONFIG_HOME when absolute, else $HOME/.config). An api key
// is an input value only: it never reaches an error, a result or a log.

import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cli, decode, ERROR_CODES } from '../../../../../packages/contract/index.ts';
import { asPfError, PfError, WrappedError } from '@polyforge/kernel';
import { hubFileName, DefaultProfile, normalizeServer, unknownProfileDetail, validName, validNamedProfile } from '@polyforge/settings';
import { ConfigLines, defaultConfigPath, editConfigFile, mappingWriteConflict, parseConfigText, renderHubFile, withConfigWriter, writeConfigAtomic } from '../../../../../packages/settings/src/index.ts';
import { diagnosticString } from '@polyforge/kernel';
import { trimSpace } from '@polyforge/contract/host';
import { padRunes } from '../../render/index.ts';
import { readError } from '../../shared/input.ts';
import type { Verb } from '../../kernel/command.ts';
import type { Op, OpContext, RawJSON } from '../../kernel/op.ts';
import { finishAs } from '../../render/index.ts';
import { callEngine, noStationAnswer } from '../../transport/index.ts';

/** The directory the Cell files live in: the Host file's (Go: filepath.Dir(DefaultConfigPath())). */
function hubDir(ctx: OpContext): string {
  return dirname(defaultConfigPath(ctx.env));
}

/** A station request; null = no station answered (noStationAnswer); a typed refusal throws. */
async function hostCall(ctx: OpContext, method: string, path: string, body?: unknown): Promise<RawJSON | null> {
  try {
    return await callEngine(ctx.engine, method, path, { body, signal: ctx.signal });
  } catch (err) {
    if (!noStationAnswer(err)) throw err;
    return null;
  }
}

/** cellList's input: none. */
export type HubListInput = Record<string, never>;

/** `pf cell list`: the Host's Cell registry, GET /profiles's answer as the station sent it (cli.ProfilesResponse). */
export const hubList: Op<HubListInput, RawJSON> = async (ctx) => callEngine(ctx.engine, 'GET', '/profiles', { signal: ctx.signal });

/**
 * `pf cell list` (Go runCell → cellList): GET /profiles on the Host face — --socket, PF_DAEMON_SOCKET, the Host
 * file's daemon_socket, no X-PF-Profile — printed as the station answered under --json, else one line per Cell. No
 * station is the transport's failure (Go's too): the registry is never read from the files here. Any other action is
 * refused before anything is read or sent.
 */
export const hubVerb: Verb = {
  usage: 'pf cell list',
  setup() {},
  async run(inv, _fs, args) {
    if (args.length === 0) throw new Error('cell: expected list (see `pf help cell`)');
    if (args[0] !== 'list') {
      throw new Error(`cell: unknown action ${diagnosticString(args[0]!)} (only list: Cells are added, changed and removed in the host page's 设置 › AIHub)`);
    }
    // the Host face, as the station's own `cell list` gets it: no Cell stamp, no Cell resolution
    finishAs(inv, await hubList(inv.hostContext(), {}), cli.ProfilesResponse, (p) => {
      for (const c of p.profiles ?? []) {
        let line = `${padRunes(c.profile, 16)} ${padRunes(c.state, 9)} ${c.server ?? ''}`;
        if (c.reason) line += `  (${c.reason})`;
        if (c.execution_disabled) line += `  [execution disabled: ${c.execution_disabled}]`;
        inv.stdout.write(line.replace(/ +$/, '') + '\n');
      }
    });
  },
};

export interface HubAddInput {
  /** a valid named profile (never `default`) */
  profile: string;
  /** the Cell's AIHub base URL */
  server: string;
  /** the Cell's api key (trimmed; refused when empty) */
  apiKey: string;
  /** a workspace path the Cell maps (with projects) */
  workspace?: string;
  /** the comma-separated projects of workspace */
  projects?: string;
}

export interface HubAddResult {
  /** the Cell file written: <config dir>/cli-<profile>.toml */
  path: string;
  /** the Host's POST /profiles answer (the Cell applied); null = no station answered — saved, applied at its next start */
  applied: RawJSON | null;
}

/** `pf cell add`: writes cli-<profile>.toml (refused when it exists or its mapping conflicts) and asks the Host to add the Cell. */
export const hubAdd: Op<HubAddInput, HubAddResult> = async (ctx, input) => {
  const { profile, server } = input;
  const ws = input.workspace ?? '';
  const projects = input.projects ?? '';
  const bad = validNamedProfile(profile);
  if (bad !== '') throw new Error(`cell add: ${bad}`);
  if (server === '') throw new Error('cell add: --server is required');
  try {
    normalizeServer(server);
  } catch (err) {
    throw new Error(`cell add: ${(err as Error).message}`, { cause: err });
  }
  if ((ws === '') !== (projects === '')) throw new Error('cell add: --workspace and --projects go together');
  if (trimSpace(input.apiKey) === '') throw new Error('cell add: an api key is required on stdin — nothing was written');
  const path = join(hubDir(ctx), hubFileName(profile));
  const exists = () => {
    if (existsSync(path)) {
      throw new Error(`cell add: ${path} already exists — use \`pf --profile ${profile} config set …\` then \`pf cell update ${profile}\``);
    }
  };
  exists();
  const text = renderHubFile({ server, apiKey: input.apiKey, workspace: ws, projects });
  let cfg;
  try {
    cfg = parseConfigText(path, text);
  } catch (err) {
    throw new WrappedError('cell add: ', err);
  }
  // a workspace another Cell maps with one of its projects, or one strictly inside another Cell's, writes nothing (polyforge#291)
  mappingWriteConflict(path, null, cfg.mapping);
  await withConfigWriter(path, () => {
    exists();
    try {
      writeConfigAtomic(path, text);
    } catch (err) {
      throw new WrappedError(`cell add: write ${path}: `, err);
    }
  });
  return { path, applied: await hostCall(ctx, 'POST', '/profiles', { profile }) };
};

export interface HubRotateKeyInput {
  /** `default` or a named Cell */
  profile: string;
  /** the new api key (trimmed; refused when empty) */
  apiKey: string;
}

/** `pf --json cell rotate-key`'s answer, field for field (never the key). */
export interface RotateKeyResult {
  profile: string;
  /** the Cell's file the key was written to */
  path: string;
  /** the Hub user the new key answers for (POST /profiles/{profile}/verify-key) */
  hub_user: string;
  /** the api_key outcome of the Host's apply (applied, pending-drain, …), "unchanged", or "saved" when no station answered the apply */
  status: string;
  detail?: string;
  outcomes: cli.ConfigKeyOutcome[];
}

/**
 * `pf cell rotate-key`: verifies the new key with the Host against the
 * Cell's AIHub identity, then writes it into the Cell's file (the locked
 * config writer) and asks the Host to apply the file. A key the Hub does
 * not verify, or no station to ask, writes nothing.
 */
export const hubRotateKey: Op<HubRotateKeyInput, RotateKeyResult> = async (ctx, input) => {
  const { profile } = input;
  const dir = hubDir(ctx);
  if (validName(profile) !== '') throw new PfError(ERROR_CODES.ErrDaemonNotFound, unknownProfileDetail(profile, dir));
  const path = join(dir, hubFileName(profile));
  let cur: string;
  try {
    cur = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') throw new PfError(ERROR_CODES.ErrDaemonNotFound, unknownProfileDetail(profile, dir));
    throw new Error(`cell rotate-key: ${readError(path, err).message}`, { cause: err });
  }
  const key = trimSpace(input.apiKey);
  if (key === '') throw new Error('cell rotate-key: an api key is required on stdin — nothing was written');
  const setKey = (text: string): string => {
    const c = new ConfigLines(text);
    c.setFlat('api_key', key);
    return c.toString();
  };
  // the edited file must load before the Hub is asked anything (a parse error of an api_key line never echoes its value)
  try {
    parseConfigText(path, setKey(cur));
  } catch (err) {
    throw suffixed(new WrappedError('cell rotate-key: ', err), ' — nothing was written');
  }
  let raw: RawJSON;
  try {
    raw = await callEngine(ctx.engine, 'POST', `/profiles/${profile}/verify-key`, { body: { api_key: key }, signal: ctx.signal });
  } catch (err) {
    if (!noStationAnswer(err)) throw err;
    throw new PfError(ERROR_CODES.ErrDaemonGone, `cell rotate-key: no daemon answers (${(err as Error).message}), so the new api key cannot be verified against Cell ${profile}'s AIHub identity — nothing was written; start the station (the host's service manager runs it) and retry`);
  }
  let v: cli.KeyVerifyResponse;
  try {
    v = decode(cli.KeyVerifyResponse, raw.toString('utf8'));
  } catch (err) {
    throw new Error(`cell rotate-key: unreadable verify-key answer: ${(err as Error).message} — nothing was written`, { cause: err });
  }
  try {
    await editConfigFile(path, setKey);
  } catch (err) {
    throw suffixed(new WrappedError('cell rotate-key: ', err), ' — the file keeps its old api key');
  }
  const res: RotateKeyResult = { profile, path, hub_user: v.user, status: 'unchanged', outcomes: [] };
  let applied: RawJSON | null;
  try {
    applied = await hostCall(ctx, 'POST', '/profiles', { profile });
  } catch (err) {
    const ae = asPfError(err)!;
    throw new PfError(ae.code, `cell rotate-key: the verified api key was written to ${path}, but the Host did not apply the file: ${ae.detail}`);
  }
  if (applied === null) {
    res.status = 'saved';
    res.detail = 'no daemon answers the apply: the Host applies the file at its next start (through the same identity check)';
    return res;
  }
  let rr: cli.ConfigReloadResponse;
  try {
    rr = decode(cli.ConfigReloadResponse, applied.toString('utf8'));
  } catch (err) {
    throw new WrappedError(`cell rotate-key: the verified api key was written to ${path}, but the Host's apply answer is unreadable: `, err);
  }
  if (rr.outcomes !== null) res.outcomes = rr.outcomes;
  for (const o of rr.outcomes ?? []) {
    if (o.key === 'api_key') {
      res.status = o.status;
      res.detail = o.detail;
    }
  }
  return res;
};

export interface HubSetServerInput {
  /** a named Cell (the default Cell's address is the Host's own) */
  profile: string;
  /** the new address of the same AIHub */
  server: string;
}

/** cellSetServer's answer. */
export interface SetServerResult {
  profile: string;
  /** the Cell's file the address was written to */
  path: string;
  /** the new address, normalized */
  server: string;
  /** the Hub user the new address answers the Cell's key for */
  hub_user: string;
  /** the server outcome of the Host's apply (pending-drain), "unchanged", or "saved" when no station answered the apply */
  status: string;
  detail?: string;
  outcomes: cli.ConfigKeyOutcome[];
}

/**
 * `cell set-server`: the Host checks the new address (it must answer the Cell's key for the same AIHub user) and
 * registers it, then the address is written into the Cell's file and the Host applies it. A refused check, or no
 * station to ask, writes nothing; a refused apply puts the old address back, so the Cell keeps its connection.
 */
export const hubSetServer: Op<HubSetServerInput, SetServerResult> = async (ctx, input) => {
  const { profile } = input;
  const dir = hubDir(ctx);
  if (profile === DefaultProfile) throw new Error("cell set-server: the default Cell's AIHub address is the Host's own; it is not changed in place");
  if (validNamedProfile(profile) !== '') throw new PfError(ERROR_CODES.ErrDaemonNotFound, unknownProfileDetail(profile, dir));
  const path = join(dir, hubFileName(profile));
  let cur: string;
  try {
    cur = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') throw new PfError(ERROR_CODES.ErrDaemonNotFound, unknownProfileDetail(profile, dir));
    throw new Error(`cell set-server: ${readError(path, err).message}`, { cause: err });
  }
  const server = trimSpace(input.server);
  try {
    normalizeServer(server);
  } catch (err) {
    throw new Error(`cell set-server: ${(err as Error).message} — nothing was written`, { cause: err });
  }
  const oldServer = parseConfigText(path, cur).server;
  const setServer = (to: string) => (text: string): string => {
    const c = new ConfigLines(text);
    c.setFlat('server', to);
    return c.toString();
  };
  try {
    parseConfigText(path, setServer(server)(cur));
  } catch (err) {
    throw suffixed(new WrappedError('cell set-server: ', err), ' — nothing was written');
  }
  let raw: RawJSON;
  try {
    raw = await callEngine(ctx.engine, 'POST', `/profiles/${profile}/prepare-server`, { body: { server }, signal: ctx.signal });
  } catch (err) {
    if (!noStationAnswer(err)) throw err;
    throw new PfError(ERROR_CODES.ErrDaemonGone, `cell set-server: no daemon answers (${(err as Error).message}), so the new address cannot be checked against Cell ${profile}'s AIHub identity — nothing was written; start the station and retry`);
  }
  let v: { server?: string; user?: string };
  try {
    v = JSON.parse(raw.toString('utf8')) as { server?: string; user?: string };
  } catch (err) {
    throw new Error(`cell set-server: unreadable prepare-server answer: ${(err as Error).message} — nothing was written`, { cause: err });
  }
  const res: SetServerResult = { profile, path, server: v.server ?? '', hub_user: v.user ?? '', status: 'unchanged', outcomes: [] };
  let unchanged = false;
  try {
    unchanged = normalizeServer(oldServer) === res.server;
  } catch {
    unchanged = false;
  }
  if (unchanged) return res;
  try {
    await editConfigFile(path, setServer(server));
  } catch (err) {
    throw suffixed(new WrappedError('cell set-server: ', err), ' — the file keeps its old server');
  }
  let applied: RawJSON | null;
  try {
    applied = await hostCall(ctx, 'POST', '/profiles', { profile });
  } catch (err) {
    const ae = asPfError(err)!;
    await editConfigFile(path, setServer(oldServer));
    // the station drops what it registered once the file is back on the address it serves
    await hostCall(ctx, 'POST', '/profiles', { profile }).catch(() => null);
    throw new PfError(ae.code, `cell set-server: the Host did not apply the new address (${ae.detail}) — the file keeps its old server`);
  }
  if (applied === null) {
    res.status = 'saved';
    res.detail = 'no daemon answers the apply: the Host applies the file at its next start (the registered address change resumes there)';
    return res;
  }
  let rr: cli.ConfigReloadResponse;
  try {
    rr = decode(cli.ConfigReloadResponse, applied.toString('utf8'));
  } catch (err) {
    throw new WrappedError(`cell set-server: the new address was written to ${path}, but the Host's apply answer is unreadable: `, err);
  }
  if (rr.outcomes !== null) res.outcomes = rr.outcomes;
  for (const o of rr.outcomes ?? []) {
    if (o.key === 'server') {
      res.status = o.status;
      res.detail = o.detail;
    }
  }
  return res;
};

/** err with text appended to its message (Go's "…: %w — <text>"), its typed cause still reachable. */
function suffixed(err: Error, text: string): Error {
  err.message += text;
  return err;
}

export interface HubRemoveInput {
  /** a named Cell (the default Cell cannot be removed) */
  profile: string;
}

export interface HubRemoveResult {
  /** the Cell file removed */
  path: string;
  /** the Host's POST /profiles answer (cli.ConfigReloadResponse: outcome `cell <profile>` removed) */
  raw: RawJSON;
}

/**
 * `pf cell remove`: removes the Cell's file, then asks the Host to apply it — a Cell whose file is gone is removed
 * (Go applyProfile → removeLocked: refused while it holds work, the Cell stopped, its state dir kept). The Host route
 * Go's verb called (DELETE /profiles/{profile}) is cut (E0 R-3), so the order turns round: when the Host refuses or no
 * station answers, the file is put back byte for byte — nothing was removed, as with Go's DELETE.
 */
export const hubRemove: Op<HubRemoveInput, HubRemoveResult> = async (ctx, input) => {
  const { profile } = input;
  if (profile === DefaultProfile) throw new Error('cell remove: the default Cell cannot be removed');
  const path = join(hubDir(ctx), hubFileName(profile));
  const file = path;
  let saved: { bytes: Buffer; mode: number } | null = null;
  await withConfigWriter(path, () => {
    try {
      saved = { bytes: readFileSync(file), mode: statSync(file).mode & 0o777 };
      rmSync(file);
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return;
      throw new WrappedError(`cell remove: its file ${path} could not be removed: `, err);
    }
  });
  try {
    return { path, raw: await callEngine(ctx.engine, 'POST', '/profiles', { body: { profile }, signal: ctx.signal }) };
  } catch (err) {
    const back = saved as { bytes: Buffer; mode: number } | null;
    if (back !== null) {
      await withConfigWriter(path, () => {
        // a file written meanwhile (a new `cell add`) is the newer truth: it stays
        if (!existsSync(file)) writeFileSync(file, back.bytes, { mode: back.mode, flag: 'wx' });
      });
    }
    throw err;
  }
};
