package aihub

// init.go: the local initialization entry, `pf aihub init`. It opens the
// core database IN PROCESS (no network listener, no HTTP route), so a
// boot process can establish the daily identity before the server
// starts — the server's own fresh-install bootstrap (bootstrapAdmin,
// usr_root) never runs on an init-initialized store, because the users
// table is not empty when it starts.
//
// The identity is the caller's — --email, --display-name, --role,
// --project and --key-name, whose defaults are the retired dist
// workstation's constants below — and every init records the store's
// schema set (schema.json, migrate.go). The in-process caller `pf
// first-boot` is retired; the subcommand is the only entry.
//
// --user-id keeps the user's id across a new empty store — absent by
// its email, the user is created with exactly that id; found (or the
// id held) under another identity, the init is refused
// aihub-identity-mismatch and nothing is written (a Cell never changes
// its user in place).
//
// Reach: a boot process only (the host's built-in hub's boot). The
// entry refuses to run inside a step or task environment (PF_WI_ID /
// PF_TASK_ID are the daemon's spawn markers — the same read `pf daemon
// ensure` uses), it shares the server's single-active lock
// (service.lock), so it never runs beside a live server, it opens no
// network listener, and the issued key's plaintext never reaches
// stdout, the log or argv — only the 0600 file --key-out names. A step
// agent cannot reach it.

import (
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"

	"github.com/silgrid/polyforge/internal/aihub/core"
)

// The retired dist workstation's fixed identity constants (Q3/Q2): the
// daily user, its role, the local project, and the key's fixed name a
// retry revokes and reissues. They are the subcommand's flag defaults.
const (
	// InitUserEmail is the daily user's fixed identity.
	InitUserEmail = "workstation@polyforge.local"
	// InitUserDisplayName is the daily user's display name.
	InitUserDisplayName = "workstation"
	// InitUserRole is the daily user's role.
	InitUserRole = "writer"
	// InitProjectName is the local project's name.
	InitProjectName = "workstation"
	// InitKeyName is the daily key's fixed name.
	InitKeyName = "workstation-first-boot"
)

// InitOptions is the local init entry's input.
type InitOptions struct {
	// DataDir is the aihub data directory (the AIHub volume in the
	// workstation).
	DataDir string
	// Email finds or creates the user: the identity a re-run finds again.
	Email string
	// DisplayName is a created user's display name.
	DisplayName string
	// Role is a created user's role: admin or writer.
	Role string
	// Project is the project created (or found) with the user as its
	// maintainer; empty means no project.
	Project string
	// KeyName is the issued key's name: a re-run revokes the user's
	// unrevoked keys of that name and issues a fresh one.
	KeyName string
	// UserID, when set, is the id the user must have: a created user
	// gets it, a found one with another id is refused.
	UserID string
}

// InitLocal runs the local initialization: it takes the
// single-active lock (the server's own service.lock), opens the core
// in process and runs the combined identity transaction
// (core.WorkstationInit), recording the store's schema.json when it
// has none (a new store before its database exists, an existing one
// after the transaction). The result's PlainKey exists exactly once,
// in the returned value — initMain lands it in the --key-out file.
//
// The entry refuses inside a step or task environment (the daemon's
// spawn markers — a step agent or task process never reaches the hub's
// identity tables through this door), beside a running server (the
// lock is held), and on a store whose schema.json does not match the
// embedded migrations (the server's own start gate, migrate.go). On a
// store the identity already exists in, the transaction only verifies
// it: the user is found by its email and never duplicated, and the key
// is reissued under its name (the retry discipline, Q2).
func InitLocal(opts InitOptions) (*core.WorkstationInitResult, error) {
	if err := refuseStepEnv("aihub init"); err != nil {
		return nil, err
	}
	release, err := lockDataDir(opts.DataDir)
	if err != nil {
		return nil, err
	}
	defer release()
	if err := recordNewStoreSchema(opts.DataDir); err != nil {
		return nil, fmt.Errorf("aihub init: record %s: %w", schemaFile, err)
	}
	if err := schemaGate(opts.DataDir); err != nil {
		return nil, fmt.Errorf("aihub init: %w", err)
	}
	db, err := core.Open(opts.DataDir)
	if err != nil {
		return nil, fmt.Errorf("aihub init: open core: %w", err)
	}
	defer db.Close()
	res, err := core.NewAdminManager(db).WorkstationInit(core.WorkstationInitRequest{
		Email:       opts.Email,
		DisplayName: opts.DisplayName,
		Role:        opts.Role,
		ProjectName: opts.Project,
		KeyName:     opts.KeyName,
		UserID:      opts.UserID,
	})
	if err != nil {
		return nil, fmt.Errorf("aihub init: %w", err)
	}
	if err := recordSchemaIfAbsent(opts.DataDir, db); err != nil {
		return nil, fmt.Errorf("aihub init: record %s: %w", schemaFile, err)
	}
	return res, nil
}

// ensureAdminLocal applies the role-only form: it opens an existing store
// only when the database file is present, applies the schema gate, and sets
// the role of the user found by email. A missing database or user changes
// nothing and writes no store.
func ensureAdminLocal(opts InitOptions) (bool, error) {
	if err := refuseStepEnv("aihub init"); err != nil {
		return false, err
	}
	if _, err := os.Stat(filepath.Join(opts.DataDir, dbFile)); err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	release, err := lockDataDir(opts.DataDir)
	if err != nil {
		return false, err
	}
	defer release()
	if err := schemaGate(opts.DataDir); err != nil {
		return false, fmt.Errorf("aihub init: %w", err)
	}
	db, err := core.Open(opts.DataDir)
	if err != nil {
		return false, fmt.Errorf("aihub init: open core: %w", err)
	}
	defer db.Close()
	found, err := core.NewAdminManager(db).EnsureRole(opts.Email, opts.Role)
	if err != nil {
		return false, fmt.Errorf("aihub init: %w", err)
	}
	return found, nil
}

// initFlags carries `pf aihub init`'s flags.
type initFlags struct {
	dataDir, keyOut                                    *string
	email, displayName, role, project, keyName, userID *string
}

// initUserIDRe is a user id --user-id accepts: core.NewID's usr_ ids.
var initUserIDRe = regexp.MustCompile(`^usr_[A-Za-z0-9]{1,64}$`)

// defineInitFlags registers `pf aihub init`'s own flags on fset. The
// subcommand's flag set is deliberately NOT part of DefineFlags (the
// server's flag set is pinned by test); the defaults are the retired
// dist workstation's constants.
func defineInitFlags(fset *flag.FlagSet) *initFlags {
	return &initFlags{
		dataDir:     fset.String("data-dir", "/var/lib/polyforge/aihub", "AIHub data directory"),
		keyOut:      fset.String("key-out", "", "the 0600 file the issued key's plaintext lands in (required unless --role admin ensures a role; the key is never printed)"),
		email:       fset.String("email", InitUserEmail, "the user's email: the identity a re-run finds again"),
		displayName: fset.String("display-name", InitUserDisplayName, "a created user's display name"),
		role:        fset.String("role", InitUserRole, "a created user's role: admin or writer"),
		project:     fset.String("project", InitProjectName, "the project created with the user as its maintainer (empty: no project)"),
		keyName:     fset.String("key-name", InitKeyName, "the issued key's name (a re-run revokes and reissues it)"),
		userID:      fset.String("user-id", "", "the id the user must have: a created user gets it, a found one with another id is refused (empty: any)"),
	}
}

// initMain executes `pf aihub init <flags>` and answers the exit code.
// The key file is written AFTER the transaction commits, through the
// same writeKeyFile the bootstrap uses (0600, a leftover file from an
// earlier run is replaced, never reused); a crash in between loses the
// plaintext — the retry revokes the same-named key and reissues (Q2),
// so nothing is stranded.
func initMain(argv []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fset := flag.NewFlagSet("pf aihub init", flag.ContinueOnError)
	fset.SetOutput(stderr)
	fl := defineInitFlags(fset)
	if err := fset.Parse(argv); err != nil {
		return 2
	}
	if fset.NArg() > 0 {
		fmt.Fprintf(stderr, "pf aihub init: unexpected arguments %v\n", fset.Args())
		return 2
	}
	if *fl.keyOut == "" {
		if *fl.role != "admin" || *fl.userID != "" {
			fmt.Fprintln(stderr, "pf aihub init: --key-out is required for an identity init; without it only --role admin (and no --user-id) ensures an existing user's role")
			return 2
		}
		found, err := ensureAdminLocal(InitOptions{DataDir: *fl.dataDir, Email: *fl.email, Role: *fl.role})
		if err != nil {
			fmt.Fprintf(stderr, "pf aihub init: %v\n", err)
			return 1
		}
		if found {
			fmt.Fprintf(stdout, "aihub init: ensured role %s for %s\n", *fl.role, *fl.email)
		} else {
			fmt.Fprintf(stdout, "aihub init: no user %s; nothing changed\n", *fl.email)
		}
		return 0
	}
	// the key's directory exists before anything commits: a key issued
	// into a missing directory would be lost (the re-run reissues, but
	// the identity and schema.json would already be written)
	if fi, err := os.Stat(filepath.Dir(*fl.keyOut)); err != nil || !fi.IsDir() {
		fmt.Fprintf(stderr, "pf aihub init: --key-out %s: its directory does not exist — create it (0700) first; nothing was written\n", *fl.keyOut)
		return 2
	}
	if *fl.role != "admin" && *fl.role != "writer" {
		fmt.Fprintf(stderr, "pf aihub init: --role must be admin or writer, got %q\n", *fl.role)
		return 2
	}
	if *fl.userID != "" && !initUserIDRe.MatchString(*fl.userID) {
		fmt.Fprintf(stderr, "pf aihub init: --user-id must be a usr_ id (usr_ and 1-64 letters or digits), got %q\n", *fl.userID)
		return 2
	}
	res, err := InitLocal(InitOptions{
		DataDir:     *fl.dataDir,
		Email:       *fl.email,
		DisplayName: *fl.displayName,
		Role:        *fl.role,
		Project:     *fl.project,
		KeyName:     *fl.keyName,
		UserID:      *fl.userID,
	})
	if err != nil {
		fmt.Fprintf(stderr, "pf aihub init: %v\n", err)
		return 1
	}
	if err := writeKeyFile(*fl.keyOut, res.PlainKey); err != nil {
		fmt.Fprintf(stderr, "pf aihub init: write %s: %v\n", *fl.keyOut, err)
		return 1
	}
	project := "no project"
	if *fl.project != "" {
		project = "the project " + *fl.project
	}
	if res.UserCreated {
		fmt.Fprintf(stdout, "aihub init: created the user %s (%s) and %s; the key is in %s (0600)\n", res.UserID, *fl.role, project, *fl.keyOut)
	} else {
		fmt.Fprintf(stdout, "aihub init: the user %s was already there (found by its email, not duplicated), %s; a fresh key is in %s (0600)\n", res.UserID, project, *fl.keyOut)
	}
	return 0
}
