package aihub

// `pf aihub init` opens the store in process, so a host's boot can establish the
// daily identity before the server starts; the server's own bootstrap then never
// runs, because the users table is not empty.
//
// Reach: a boot process only. It refuses a step or task environment, shares the
// server's single-active lock and opens no network listener; the issued key's
// plaintext reaches only the 0600 --key-out file, never stdout, the log or argv.

import (
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"

	"github.com/silgrid/polyforge/internal/aihub/core"
)

// The flag defaults.
const (
	InitUserEmail       = "workstation@polyforge.local"
	InitUserDisplayName = "workstation"
	InitUserRole        = "writer"
	InitProjectName     = "workstation"
	InitKeyName         = "workstation-first-boot"
)

type InitOptions struct {
	DataDir string
	// Email is the identity a re-run finds again.
	Email       string
	DisplayName string
	// Role is admin or writer.
	Role string
	// Project is created (or found) with the user as its maintainer; empty
	// means no project.
	Project string
	// KeyName: a re-run revokes the user's unrevoked keys of that name and
	// issues a fresh one.
	KeyName string
	// UserID, when set, is the id the user must have: a created user gets it,
	// a found one with another id is refused.
	UserID string
}

// InitLocal finds the user by its email, never duplicates it, and reissues the key
// under its name. A new store's schema.json is recorded before its database exists,
// an existing store's after the transaction. The result's PlainKey exists only in
// the returned value.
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

// ensureAdminLocal sets the role of the user found by email; a missing database or
// user changes nothing and writes no store.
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

type initFlags struct {
	dataDir, keyOut                                    *string
	email, displayName, role, project, keyName, userID *string
}

// initUserIDRe matches core.NewID's usr_ ids.
var initUserIDRe = regexp.MustCompile(`^usr_[A-Za-z0-9]{1,64}$`)

// defineInitFlags is deliberately not part of DefineFlags: that set is the server's knobs, pinned by test.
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

// initMain writes the key file after the transaction commits: a crash in between
// loses the plaintext, and the retry revokes the same-named key and reissues it.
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
	// checked before anything commits: a key issued into a missing directory
	// would be lost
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
