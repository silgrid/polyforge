package cli

import (
	"flag"
	"fmt"
	"strings"

	"github.com/silgrid/polyforge/internal/aihub"
)

// aihubServerUsage is the `pf help aihub` text: the server entry's
// launch surface, with the flags rendered from the one flag definition
// (aihub.DefineFlags) the real entry parses.
var aihubServerUsage = `pf aihub [--flag value] ...

pf aihub runs the v1 aihub server in the foreground on the service host:
single-active (an exclusive lock on <data-dir>/service.lock), SQLite-backed,
one HTTP port for the business face, the admin face and the git proxy. A
fresh data dir seeds one bootstrap admin whose api key is written to
<data-dir>/bootstrap-admin.key (0600). SIGINT/SIGTERM drains and stops.
The real entry is assembled: cmd/pf/main.go intercepts ` + "`pf aihub`" + ` argv
before CLI dispatch and calls internal/aihub.Main. This CLI registration
exists only to serve ` + "`pf help aihub`" + ` presentation. It needs no
cli.toml and no aihub api key.

pf aihub init [--data-dir D] --key-out F [--email E] [--display-name N]
              [--role admin|writer] [--project P] [--key-name K]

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
has none. The host's built-in AIHub runs it.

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
aihub-restore-interrupted (it never creates a new store there). Both
refuse a step or task environment and hold the single-active lock
(aihub-integrity-failed, aihub-snapshot-invalid name a bad copy).

Flags:
` + aihubServerFlagsHelp()

// aihubServerFlagsHelp renders the server's flags (aihub.DefineFlags)
// and each local store subcommand's (aihub.SubcommandFlagSets).
func aihubServerFlagsHelp() string {
	fs := flag.NewFlagSet("pf aihub", flag.ContinueOnError)
	aihub.DefineFlags(fs)
	var b strings.Builder
	fs.SetOutput(&b)
	fs.PrintDefaults()
	for _, sub := range aihub.SubcommandFlagSets() {
		fmt.Fprintf(&b, "\n%s flags:\n", sub.Name())
		sub.SetOutput(&b)
		sub.PrintDefaults()
	}
	return b.String()
}

var cmdAihubServer = &Command{
	Name:    "aihub",
	Group:   GroupProcess,
	Summary: "Run the aihub server on the service host (main.go intercepts `pf aihub` before CLI dispatch; this verb serves `pf help aihub` only)",
	Usage:   aihubServerUsage,
	Setup:   func(fs *flag.FlagSet) { aihub.DefineFlags(fs) },
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		// In a correct build this Run is unreachable: cmd/pf/main.go
		// intercepts `pf aihub` argv and calls aihub.Main. If it is ever
		// reached, the only honest answer is the launch-surface help.
		fmt.Fprint(ctx.Stdout, aihubServerUsage)
		return nil
	},
}
