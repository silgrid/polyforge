// aihub.ts — `pf aihub` (Go:
// internal/polyforge/cli/verbs_aihub_server.go and cmd/pf/main.go's
// intercept). bin/pf hands `pf aihub <args>` to the built-in AIHub binary,
// <bundle>/station/aihub/aihub, by process.execve before any CLI dispatch
// (same pid; the binary reads its arguments from argv[1:], as Go's
// aihub.Main(os.Args[1:]) did) — CONTRACT appendix D2. What reaches the
// verb table is the help-only face Go kept: `pf help aihub` and an
// in-process run of the verb print the launch surface, rendered from the
// server's flag definitions (internal/aihub/main.go DefineFlags and
// SubcommandFlagSets, kept the same as the binary's: --backup-keep and
// init --user-id and check included.

import { accessSync, constants, realpathSync } from 'node:fs';
import { errnoText } from '../transport/uds.ts';
import { dirname, join } from 'node:path';
import { FlagSet, type Writer } from './flag.ts';
import type { Verb } from './command.ts';

const DATA_DIR = '/var/lib/polyforge/aihub';
const DATA_DIR_USAGE = 'AIHub data directory';

/** internal/aihub/main.go DefineFlags (the server's knobs). */
export function defineAihubFlags(fs: FlagSet): void {
  fs.string('data-dir', DATA_DIR, DATA_DIR_USAGE);
  fs.string('listen', ':8420', 'HTTP listen address');
  fs.duration('git-janitor-period', 3_600_000, 'bare-repo gc/repack period');
  fs.int('backup-keep', 3, 'how many aihub-<time>.db database snapshots backups/ keeps after each new one (at least 1: below 1 the server exits 2)');
  fs.duration('machines-stale-after', 300_000, 'machines liveness threshold for the stale projection (default 5m = 5× heartbeat default)');
  fs.bool('version', false, 'print version and exit');
}

/** internal/aihub SubcommandFlagSets: init, migrate, snapshot, restore, check. */
function subcommandFlagSets(out: Writer): FlagSet[] {
  const init = new FlagSet('pf aihub init', out);
  init.string('data-dir', DATA_DIR, DATA_DIR_USAGE);
  init.string('display-name', 'workstation', "a created user's display name");
  init.string('email', 'workstation@polyforge.local', "the user's email: the identity a re-run finds again");
  init.string('key-name', 'workstation-first-boot', "the issued key's name (a re-run revokes and reissues it)");
  init.string('key-out', '', "the 0600 file the issued key's plaintext lands in (required unless --role admin ensures a role; the key is never printed)");
  init.string('project', 'workstation', 'the project created with the user as its maintainer (empty: no project)');
  init.string('role', 'writer', "a created user's role: admin or writer");
  init.string('user-id', '', 'the id the user must have: a created user gets it, a found one with another id is refused (empty: any)');
  const migrate = new FlagSet('pf aihub migrate', out);
  migrate.bool('check', false, 'list the pending versions and change nothing (exit 3 when any is pending)');
  migrate.string('data-dir', DATA_DIR, DATA_DIR_USAGE);
  const snapshot = new FlagSet('pf aihub snapshot', out);
  snapshot.string('data-dir', DATA_DIR, DATA_DIR_USAGE);
  snapshot.string('out', '', 'the snapshot directory to create (required; must not exist)');
  const restore = new FlagSet('pf aihub restore', out);
  restore.string('aside', '', 'where the current data dir is moved aside (required; must not exist; never deleted)');
  restore.string('data-dir', DATA_DIR, DATA_DIR_USAGE);
  restore.string('from', '', 'the snapshot directory to restore (required; kept as it is)');
  const check = new FlagSet('pf aihub check', out);
  check.string('data-dir', DATA_DIR, DATA_DIR_USAGE);
  return [init, migrate, snapshot, restore, check];
}

/** aihubServerFlagsHelp: the server's flags and each local store subcommand's. */
function aihubServerFlagsHelp(): string {
  let b = '';
  const out = { write: (c: string | Uint8Array) => (b += typeof c === 'string' ? c : Buffer.from(c).toString('utf8')) };
  const fs = new FlagSet('pf aihub', out);
  defineAihubFlags(fs);
  fs.printDefaults();
  for (const sub of subcommandFlagSets(out)) {
    b += `\n${sub.name} flags:\n`;
    sub.printDefaults();
  }
  return b;
}

const aihubServerUsageText = `pf aihub [--flag value] ...

pf aihub runs the v1 aihub server in the foreground on the service host:
single-active (an exclusive lock on <data-dir>/service.lock), SQLite-backed,
one HTTP port for the business face, the admin face and the git proxy. A
fresh data dir seeds one bootstrap admin whose api key is written to
<data-dir>/bootstrap-admin.key (0600). SIGINT/SIGTERM drains and stops.
The real entry is the AIHub binary: before CLI dispatch, pf hands
\`pf aihub\` and its arguments unchanged to the built-in AIHub next to it
in the Bundle, station/aihub/aihub (exec: the same pid and environment).
This CLI registration exists only to serve \`pf help aihub\`
presentation. It needs no config.toml and no aihub api key.

pf aihub init [--data-dir D] --key-out F [--email E] [--display-name N]
              [--role admin|writer] [--project P] [--key-name K]
              [--user-id U]
pf aihub init [--data-dir D] --role admin

The local initialization entry (polyforge#176, polyforge#286): it opens
the core database IN PROCESS — no network listener, no HTTP route — and
establishes one identity in one transaction before any server starts on
the data dir (a server started afterwards finds the users table
non-empty and its own fresh-install bootstrap never fires): the user,
found by --email or created with --display-name and --role, the project
--project names with the user as its maintainer (an empty --project
creates none), and a fresh API key named --key-name. The defaults are
the retired dist workstation's identity. It refuses to run inside a step or task
environment, beside a running server (the single-active lock) and on a
store whose schema.json does not match this binary's migrations, and the
issued key's plaintext lands only in the 0600 file --key-out names —
never on stdout. On an initialized store the user is found by its email,
never duplicated, and the same-named key is revoked and reissued. It
records the store's schema set in <data-dir>/schema.json when the store
has none. --user-id pins the user's id: a created user gets it, and a
user found by its email with another id (or the id held by another
email) is refused aihub-identity-mismatch with nothing written. The
second form takes no --key-out and no --user-id: it finds the user by
--email in an existing store and sets its role to admin; an absent store
or user changes nothing, creates no user, project or membership and
issues or revokes no key. The host's built-in AIHub runs it.

pf aihub migrate [--data-dir D] [--check]

Applies the deploy/sql migrations embedded in this binary to a store pf
aihub init created (one with a schema.json), each version in its own
transaction with foreign_keys off, probe-guarded, its expected_deltas
checked, and records each version in schema.json ahead of its
upgrade.sql, marked "applying" until it committed (a store left marked
lists the version pending until a migrate's probe settles it). --check lists
the pending versions and changes nothing: exit 0 up to date, 3 pending.
A store recording a version this binary does not embed is refused
(aihub-schema-newer). The server refuses to start on a store with a
schema.json that records such a version (aihub-schema-newer) or misses an
embedded one (aihub-schema-pending); a store without one starts as
before.

pf aihub snapshot [--data-dir D] --out S
pf aihub restore [--data-dir D] --from S --aside Q

snapshot copies the store into the new directory S: the database by
VACUUM INTO (integrity_check and per-table row counts in S/manifest.json),
the immutable git objects as hard links, every other file as a copy,
published by renaming S.partial to S. restore checks the snapshot, builds
D.restore from it (S is kept), moves D aside to Q (never deleted) and
renames D.restore to D, both renames under a swap lock every opener of
the store takes; the same command re-entered after a crash finishes or
answers that it is done, and until it does an opener of D is refused
aihub-restore-interrupted (it never creates a new store there). A
snapshot whose manifest records a schema version this binary does not
embed is refused aihub-schema-newer before D is touched. Both refuse a
step or task environment and hold the single-active lock
(aihub-integrity-failed, aihub-snapshot-invalid name a bad copy).

pf aihub check [--data-dir D]

Runs SQLite's quick_check on a stopped store (the database opened
read-write, so a WAL a killed server left is recovered first; no row
changes): exit 0 ok, 4 damaged (aihub-integrity-failed and SQLite's
first lines on stderr), 1 no store, the lock held or a refusal. It
refuses a step or task environment and holds the single-active lock. The
host's built-in AIHub runs it before it migrates or serves a store whose
server did not stop cleanly.

Flags:
`;

/** `pf help aihub`'s usage (Go: aihubServerUsage). */
export function aihubServerUsage(): string {
  return aihubServerUsageText + aihubServerFlagsHelp();
}

/** The help-only verb (Go cmdAihubServer): reached only in-process; bin/pf forwards first. */
export const aihubVerb: Verb = {
  get usage() {
    return aihubServerUsage();
  },
  setup(fs) {
    defineAihubFlags(fs);
  },
  async run(cli) {
    cli.stdout.write(aihubServerUsage());
  },
};

/** The built-in AIHub binary next to this bin/pf: <bundle>/station/aihub/aihub (bin/pf is <bundle>/bin/pf). */
export function aihubBinary(pfPath: string): string {
  return join(dirname(dirname(realpathSync(pfPath))), 'station', 'aihub', 'aihub');
}

/**
 * Hands `pf aihub <args>` to the AIHub binary (CONTRACT D2): process.execve
 * keeps the pid; argv[0] is the binary, the rest the arguments after
 * `aihub`; the environment passes unchanged. Returns only on failure
 * (the error to report).
 */
export function forwardAihub(pfPath: string, args: readonly string[], env: NodeJS.ProcessEnv): Error {
  let bin: string;
  try {
    bin = aihubBinary(pfPath);
    // execve aborts the process on failure (Node): check it can run first
    accessSync(bin, constants.X_OK);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return new Error(err.path ? `${err.path}: ${errnoText(err.code)}` : err.message, { cause: e });
  }
  process.execve!(bin, [bin, ...args], env);
  return new Error('execve returned');
}
