// admin.ts — `pf whoami`, `pf users`, `pf api-keys`, `pf backup`,
// `pf machines` (polyforge#286 dev.29 C3; Go: internal/polyforge/cli/
// verbs_admin.go, the management face M1–M5: same port, same auth, admin
// unless noted). Each verb parses argv, calls its op (ops.ts) and renders.
// The Cell is resolved (GET /profiles) where Go builds its aihub client:
// users and api-keys right after the action check, before the action's own
// flags; whoami, backup and machines at their one request.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, go, type GoType } from '../../../../contract/index.ts';
import { dataDir } from '../../../../settings/src/index.ts';
import { privateKeyFromSeed, publicKeyRaw } from '../../machinesign/index.ts';
import { parseCommandArgs, subFlags, type Verb } from '../../../../../apps/pf/src/kernel/index.ts';
import { goQuote, readFileError, trimSpace } from '@polyforge/pf-core/gostd';
import { finish, finishAs, finishLine, finishOrRaw, itemList, printJSON } from '../../../../../apps/pf/src/render/index.ts';
import {
  apiKeysCreate, apiKeysList, apiKeysRevoke, backup, machinesList, machinesPrimary, machinesRekey, usersCreate, usersGet, usersList, usersPatch, usersSearch, whoami,
} from './ops.ts';
import { renderApiKeys, renderMachines, renderUsers, renderUserSearch, UserSummaryList } from '../../../../../apps/pf/src/verbs/admin/render.ts';

// ---- whoami (polyforge#286) ----------------------------------------------------

export const whoamiVerb: Verb = {
  usage: 'pf whoami\n' +
    '\n' +
    "Reads GET /api/v1/me through the Cell's connection (any key). --json is\n" +
    'the server body: {id, display_name, user_type, role, project_scope?,\n' +
    'primary_machine_id?}.',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length !== 0) throw new Error('whoami: no arguments');
    const raw = await whoami(await cli.opContext());
    finishAs(cli, raw, api.Me, (me) => {
      const scope = (me.project_scope ?? '') !== '' ? 'key scoped to project ' + me.project_scope : 'unscoped key';
      cli.stdout.write(`${me.display_name ?? ''} (${me.id ?? ''}): ${me.user_type ?? ''} user, global role ${me.role ?? ''}, ${scope}\n`);
    });
  },
};

// ---- users (M1) ----------------------------------------------------------------

export const usersVerb: Verb = {
  usage: 'pf users create --display-name N [--email E] [--user-type human|machine] [--role writer|admin]\n' +
    'pf users list\n' +
    'pf users get <id>\n' +
    'pf users patch <id> [--display-name N] [--role writer|admin]\n' +
    'pf users search <text>\n' +
    '\n' +
    'create: a human user (the default type) needs --email; a machine user\n' +
    'needs none. Give the new user an api key with `pf api-keys create --user <id>`.\n' +
    'search (an admin, or a human maintainer of an active project) lists the\n' +
    'human users whose display name contains <text>: id, type and display\n' +
    'name only, at most 20 rows (total counts every match).',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error('users: expected create|list|get|patch|search');
    const ctx = await cli.opContext();
    const [sub, ...rest] = args as [string, ...string[]];
    switch (sub) {
      case 'create': {
        const f = subFlags(cli, 'users create');
        const name = f.string('display-name', '', 'human-readable display name (required)');
        const email = f.string('email', '', 'email address (required for a human user)');
        const kind = f.string('user-type', 'human', 'human|machine');
        const role = f.string('role', 'writer', 'writer|admin (global role)');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 0 || name.value === '') throw new Error('users create: --display-name is required');
        const raw = await usersCreate(ctx, { display_name: name.value, email: email.value, user_type: kind.value, role: role.value });
        finishAs(cli, raw, api.User, (u) => cli.stdout.write(`created user ${u.id ?? ''} (${u.user_type ?? ''}, ${u.role ?? ''})\n`));
        return;
      }
      case 'list': {
        const raw = await usersList(ctx);
        finishAs(cli, raw, itemList(api.User), (l) => renderUsers(cli.stdout, l.items));
        return;
      }
      case 'get': {
        if (rest.length !== 1) throw new Error('users get: expected exactly one user id');
        const raw = await usersGet(ctx, { id: rest[0]! });
        finish(cli, raw, () => printJSON(cli.stdout, raw ?? ''));
        return;
      }
      case 'patch': {
        const f = subFlags(cli, 'users patch');
        const name = f.string('display-name', '', 'new display name');
        const role = f.string('role', '', 'writer|admin');
        const ids = parseCommandArgs(f, rest);
        if (ids.length !== 1 || (name.value === '' && role.value === '')) throw new Error('users patch: expected <id> and at least one of --display-name / --role');
        const raw = await usersPatch(ctx, { id: ids[0]!, display_name: name.value, role: role.value });
        finishLine(cli, raw, `user ${ids[0]!} updated\n`);
        return;
      }
      case 'search': {
        if (rest.length !== 1 || trimSpace(rest[0]!) === '') throw new Error('users search: expected exactly one non-blank search text (quote a name with spaces)');
        const raw = await usersSearch(ctx, { text: rest[0]! });
        finishAs(cli, raw, UserSummaryList, (l) => renderUserSearch(cli.stdout, l));
        return;
      }
      default:
        throw new Error(`users: unknown action ${goQuote(sub)}`);
    }
  },
};

// ---- api-keys (M2) -------------------------------------------------------------

export const apiKeysVerb: Verb = {
  usage: 'pf api-keys create --user U [--name N] [--project-scope P]\n' +
    'pf api-keys list\n' +
    'pf api-keys revoke <id>',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error('api-keys: expected create|list|revoke');
    const ctx = await cli.opContext();
    const [sub, ...rest] = args as [string, ...string[]];
    switch (sub) {
      case 'create': {
        const f = subFlags(cli, 'api-keys create');
        const user = f.string('user', '', 'user id to mint the key for (required)');
        const scope = f.string('project-scope', '', 'optional project scope (narrows, never grants)');
        const name = f.string('name', '', 'optional key name');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 0 || user.value === '') throw new Error('api-keys create: --user is required');
        const raw = await apiKeysCreate(ctx, { user: user.value, name: name.value, projectScope: scope.value });
        finish(cli, raw, () => {
          printJSON(cli.stdout, raw ?? '');
          cli.stdout.write('NOTE: the key plaintext is shown exactly once and never stored.\n');
        });
        return;
      }
      case 'list': {
        const raw = await apiKeysList(ctx);
        finish(cli, raw, () => renderApiKeys(cli.stdout, raw));
        return;
      }
      case 'revoke': {
        if (rest.length !== 1) throw new Error('api-keys revoke: expected exactly one key id');
        const raw = await apiKeysRevoke(ctx, { id: rest[0]! });
        finishLine(cli, raw, `key ${rest[0]!} revoked\n`);
        return;
      }
      default:
        throw new Error(`api-keys: unknown action ${goQuote(sub)}`);
    }
  },
};

// ---- backup (M4) ---------------------------------------------------------------

const BackupAnswer: GoType<{ backup?: string }> = go.struct('cli.backupAnswer', () => [go.field('backup', go.string)]);

export const backupVerb: Verb = {
  usage: 'pf backup\n' +
    '  Writes a consistent snapshot of the database (VACUUM INTO) under the server\'s data dir backups/, on the same disk.\n' +
    '  Memories live in the database, so it holds every memory; it does NOT include the git repos (git/).\n' +
    '  For a full backup use the backup steps of .polyforge/deploy.sh, or copy the whole data dir.',
  setup() {},
  async run(cli) {
    const raw = await backup(await cli.opContext());
    finishOrRaw(cli, raw, BackupAnswer, (resp) => {
      cli.stdout.write(`snapshot written: ${resp.backup ?? ''}\n`);
      return true;
    });
  },
};

// ---- machines (M3 heartbeat wiring) --------------------------------------------

/** Go's base64.StdEncoding.DecodeString (newlines skipped, padding required); null = not base64. */
function stdBase64(s: string): Buffer | null {
  const t = s.replace(/[\r\n]/g, '');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(t)) return null;
  return Buffer.from(t, 'base64');
}

/** Go publicKeyFromFile: the base64 public half of a machine key file (the daemon's 32-byte hex seed, or a base64 raw seed/public/private key). */
export function publicKeyFromFile(path: string): string {
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch (e) {
    throw new Error(`read ${path}: ${readFileError(path, e).message}`, { cause: e });
  }
  const text = trimSpace(raw.toString('utf8'));
  if (/^(?:[0-9a-fA-F]{2})*$/.test(text) && text.length === 64) return publicKeyRaw(privateKeyFromSeed(Buffer.from(text, 'hex'))).toString('base64');
  const b = stdBase64(text);
  // a raw seed and a raw public key are both 32 bytes: 32 reads as a seed
  if (b !== null && b.length === 32) return publicKeyRaw(privateKeyFromSeed(b)).toString('base64');
  if (b !== null && b.length === 64) return b.subarray(32).toString('base64');
  throw new Error(`${path} carries neither a 32-byte hex seed nor a base64 key`);
}

export const machinesVerb: Verb = {
  usage: 'pf machines list\n' +
    'pf machines rekey <machine> [--public-key <base64> | --key-file <path>]\n' +
    'pf machines primary [<machine>]\n\n' +
    'list and rekey require an admin credential. rekey without a key source\n' +
    'reads the local <data-dir>/machine-key seed and rebinds its public half.\n\n' +
    'primary shows your primary host: the one machine that claims the work\n' +
    'items you execute (those assigned to you, else the ones claim_for names\n' +
    'you on, else the ones you filed) — the first machine you registered,\n' +
    'until you name another. With a machine (one you operate) it names that\n' +
    'one; another host never claims them, even while yours is offline.',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error('machines: expected list|rekey|primary');
    switch (args[0]) {
      case 'list': {
        if (args.length !== 1) throw new Error('machines list: no arguments');
        const raw = await machinesList(await cli.opContext());
        finishAs(cli, raw, api.MachinesList, (l) => renderMachines(cli.stdout, l));
        return;
      }
      case 'rekey': {
        const f = subFlags(cli, 'machines rekey');
        const pub = f.string('public-key', '', 'base64 Ed25519 public key');
        const keyFile = f.string('key-file', '', 'file carrying the hex seed or a base64 key');
        const rest = parseCommandArgs(f, args.slice(1));
        if (rest.length !== 1) throw new Error('machines rekey: expected exactly one machine id');
        if (pub.value !== '' && keyFile.value !== '') throw new Error('machines rekey: --public-key and --key-file are exclusive');
        let key = pub.value;
        let source = '--public-key';
        if (key === '') {
          let path = keyFile.value;
          source = path;
          if (path === '') path = join(dataDir(cli.env.HOME ?? ''), 'machine-key');
          try {
            key = publicKeyFromFile(path);
          } catch (e) {
            throw new Error(`machines rekey: ${(e as Error).message}`, { cause: e });
          }
        }
        const raw = await machinesRekey(await cli.opContext(), { machine: rest[0]!, publicKey: key });
        finishLine(cli, raw, `machine ${rest[0]!} rebound to the public key from ${source}\n`);
        return;
      }
      case 'primary': {
        if (args.length > 2) throw new Error('machines primary: expected at most one machine id');
        const ctx = await cli.opContext();
        const raw = args.length === 2 ? await machinesPrimary(ctx, { machine: args[1]! }) : await whoami(ctx);
        finishAs(cli, raw, api.Me, (me) => {
          const primary = me.primary_machine_id ?? '';
          cli.stdout.write(primary === '' ? `${me.display_name ?? ''} (${me.id ?? ''}) has no primary host: no machine registered yet\n`
            : `${me.display_name ?? ''} (${me.id ?? ''}): primary host ${primary}\n`);
        });
        return;
      }
      default:
        throw new Error(`machines: unknown action ${goQuote(args[0]!)}`);
    }
  },
};
