// Package aihub is the v1 server assembly behind `pf aihub`:
// single-active, SQLite-backed, one HTTP port for the business face, the
// admin face and the git proxy. Its one binary is cmd/aihub, which calls
// Main with its whole argv; on a host `pf aihub <args>` hands <args> to
// that binary (the Bundle's station/aihub/aihub) unchanged.
//
// Entry-point reach: Main is the service host's server entry, run by a
// human operator (or the deployed container's entrypoint). It holds no
// aihub client credential and adds no path by which a step agent reaches
// aihub; a step agent still reaches memory only through its station. Its
// local store subcommands — init, migrate, snapshot, restore, check — refuse
// a step or task environment, hold service.lock and open no listener
// (init.go, migrate.go, snapshot.go, check.go).
//
// Architecture: docs/design/polyforge-vnext/reference.md §4.
// Modules: internal/aihub/{core,memory,git,server}.
package aihub

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/git"
	"github.com/silgrid/polyforge/internal/aihub/memory"
	"github.com/silgrid/polyforge/internal/aihub/server"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/version"
)

// lockDataDir takes the exclusive single-active lock. Uses an open file
// descriptor held for the process lifetime (flock), matching the v0
// service.lock discipline; a second aihub fails immediately.
//
// The data dir is found or created under the swap lock (lockSwap), the
// one `pf aihub restore` holds around its renames (review G-3): an
// opener never sees D gone between restore's D → Q and D.restore → D,
// and a D that is gone while D.restore exists — a restore killed between
// the two — is refused aihub-restore-interrupted instead of becoming a
// new empty store (the same restore command finishes it).
func lockDataDir(dataDir string) (func(), error) {
	dataDir = filepath.Clean(dataDir)
	releaseSwap, err := lockSwap(dataDir)
	if err != nil {
		return nil, err
	}
	defer releaseSwap()
	if _, err := os.Lstat(dataDir); errors.Is(err, fs.ErrNotExist) {
		built := dataDir + restoreSuffix
		if ok, err := exists(built); err != nil {
			return nil, err
		} else if ok {
			return nil, fmt.Errorf("aihub-restore-interrupted: %s does not exist and %s is an interrupted restore's store — finish it with the same `pf aihub restore --data-dir %s --from S --aside Q` before a store is opened here", dataDir, built, dataDir)
		}
	} else if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(dataDir+"/service.lock", os.O_CREATE|os.O_RDWR, 0o640)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, core.Fail(api.ErrCoreLockHeld, "LOCK_HELD", "another aihub process holds %s/service.lock", dataDir)
	}
	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}, nil
}

// lockSwap takes the swap lock of dataDir: an exclusive flock on its
// parent directory, waited for. It is held only for a few syscalls — by
// lockDataDir while it finds or creates the data dir and takes
// service.lock, by restore around its renames — never for a process's
// lifetime, so stores that share a parent never wait on one another for
// long. A lock on the directory itself adds no file to the layout.
func lockSwap(dataDir string) (func(), error) {
	parent := filepath.Dir(filepath.Clean(dataDir))
	if err := os.MkdirAll(parent, 0o750); err != nil {
		return nil, err
	}
	f, err := os.Open(parent)
	if err != nil {
		return nil, err
	}
	for {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
		if !errors.Is(err, syscall.EINTR) {
			break
		}
	}
	if err != nil {
		f.Close()
		return nil, fmt.Errorf("the swap lock on %s: %w", parent, err)
	}
	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}, nil
}

// Flags carries the command-line configuration DefineFlags fills.
type Flags struct {
	dataDir     string
	listen      string
	janitorFreq time.Duration
	// backupKeep: how many aihub-<time>.db database snapshots backups/
	// keeps after each POST /api/v1/admin/backup (core.AdminManager.Backup).
	backupKeep int
	// Machines liveness threshold for GET /api/v1/machines: 5× the
	// daemon heartbeat default (60s). Tune to ≥5× the actual
	// -heartbeat-every the fleet runs with.
	staleAfter time.Duration
	// --version / -version: print the build-injected version string
	// (internal/version.Version, the git tag at build; "dev" un-injected)
	// and exit 0 — before any data-dir lock or server start.
	showVersion bool
	// feedbackProject opens the feedback intake (server/feedback.go) and
	// names the project its reports are filed in; empty keeps it closed.
	feedbackProject string
}

// DefineFlags registers the `pf aihub` command-line flags on fs (Main
// and the help-only CLI verb share it). These are the ONLY knobs the
// server has: the HTTP pressure bounds (header
// deadline, idle timeout, header size — internal/aihub/server) are
// constants and are deliberately NOT registered here.
func DefineFlags(fs *flag.FlagSet) *Flags {
	f := &Flags{
		dataDir:     "/var/lib/polyforge/aihub",
		listen:      ":8420",
		janitorFreq: time.Hour,
		backupKeep:  core.DefaultBackupKeep,
		staleAfter:  5 * time.Minute,
	}
	fs.StringVar(&f.dataDir, "data-dir", f.dataDir, "AIHub data directory")
	fs.StringVar(&f.listen, "listen", ":8420", "HTTP listen address")
	fs.DurationVar(&f.janitorFreq, "git-janitor-period", f.janitorFreq, "bare-repo gc/repack period")
	fs.IntVar(&f.backupKeep, "backup-keep", f.backupKeep, "how many aihub-<time>.db database snapshots backups/ keeps after each new one (at least 1: below 1 the server exits 2)")
	fs.DurationVar(&f.staleAfter, "machines-stale-after", f.staleAfter, "machines liveness threshold for the stale projection (default 5m = 5× heartbeat default)")
	fs.BoolVar(&f.showVersion, "version", false, "print version and exit")
	fs.StringVar(&f.feedbackProject, "feedback-project", "", "open the feedback intake and file its reports as draft work items in this project (empty: closed, its routes answer 404)")
	return f
}

// SubcommandFlagSets answers each `pf aihub <subcommand>`'s own flag set
// (init, migrate, snapshot, restore, check), registered by the same functions
// the subcommands parse with — the CLI's help text and its
// documentation-drift check read them, never a prose scan.
func SubcommandFlagSets() []*flag.FlagSet {
	in := flag.NewFlagSet("pf aihub init", flag.ContinueOnError)
	defineInitFlags(in)
	mi := flag.NewFlagSet("pf aihub migrate", flag.ContinueOnError)
	defineMigrateFlags(mi)
	sn := flag.NewFlagSet("pf aihub snapshot", flag.ContinueOnError)
	defineSnapshotFlags(sn)
	re := flag.NewFlagSet("pf aihub restore", flag.ContinueOnError)
	defineRestoreFlags(re)
	ch := flag.NewFlagSet("pf aihub check", flag.ContinueOnError)
	defineCheckFlags(ch)
	return []*flag.FlagSet{in, mi, sn, re, ch}
}

// Main executes `pf aihub <flags>` and returns the process exit code.
// Fatal start-up errors exit through log.Fatalf as before.
func Main(argv []string, stdin io.Reader, stdout, stderr io.Writer) int {
	// The local store subcommands — `pf aihub init` (polyforge#176), and
	// migrate, snapshot, restore and check (polyforge#286) — each with its own
	// flag set, dispatched before the server's own flags so DefineFlags
	// stays exactly the server's knobs (main_test.go pins that set).
	if len(argv) > 0 {
		switch argv[0] {
		case "init":
			return initMain(argv[1:], stdin, stdout, stderr)
		case "migrate":
			return migrateMain(argv[1:], stdout, stderr)
		case "snapshot":
			return snapshotMain(argv[1:], stdout, stderr)
		case "restore":
			return restoreMain(argv[1:], stdout, stderr)
		case "check":
			return checkMain(argv[1:], stdout, stderr)
		}
	}
	fs := flag.NewFlagSet("pf aihub", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fl := DefineFlags(fs)
	if err := fs.Parse(argv); err != nil {
		if err == flag.ErrHelp {
			return 0
		}
		return 2
	}

	if fl.showVersion {
		fmt.Fprintln(stdout, version.Version)
		return 0
	}
	if fl.backupKeep < 1 {
		fmt.Fprintf(stderr, "pf aihub: --backup-keep must be at least 1 (the newest snapshot is never removed), got %d\n", fl.backupKeep)
		return 2
	}

	// A misspelt switch must not leave the registry open to every account.
	publishAdminOnly, err := registryPublishPolicy(os.Getenv(RegistryPublishEnv))
	if err != nil {
		fmt.Fprintf(stderr, "pf aihub: %v\n", err)
		return 2
	}

	// Single-active guard: exclusive lock on the data dir (CORE-508).
	release, err := lockDataDir(fl.dataDir)
	if err != nil {
		log.Fatalf("aihub: %v", err)
	}
	defer release()

	// The schema start gate (polyforge#286): a store with a schema.json
	// (one `pf aihub init` created) must carry exactly the embedded
	// migrations — never a version this binary does not know, never one
	// it embeds still pending. No schema.json, no gate.
	if err := schemaGate(fl.dataDir); err != nil {
		log.Fatalf("aihub: %v", err)
	}
	// A store without schema.json is judged by the work-item states'
	// version alone (sharedStoreGate).
	if err := sharedStoreGate(fl.dataDir); err != nil {
		log.Fatalf("aihub: %v", err)
	}

	db, err := core.Open(fl.dataDir)
	if err != nil {
		log.Fatalf("aihub: open core: %v", err)
	}
	defer db.Close()

	// Fresh-install bootstrap: an empty users table gets one admin; its
	// one-time api key goes to a 0600 file in the data dir, never to the
	// log (under compose the log is persisted by docker logs).
	if keyFile := bootstrapAdmin(db, fl.dataDir); keyFile != "" {
		log.Printf("aihub: fresh install: seeded bootstrap admin usr_root — its api key is in %s (0600; store it, then delete the file)", keyFile)
	}

	gitMgr, err := git.NewManager(fl.dataDir, core.NewOwnerManager(db))
	if err != nil {
		log.Fatalf("aihub: git manager: %v", err)
	}

	jan := git.NewJanitor(gitMgr, fl.janitorFreq)
	jan.Start()
	defer jan.Stop()

	srv := server.New(db, fl.dataDir, gitMgr)
	srv.StaleAfter = fl.staleAfter
	srv.PublishAdminOnly = publishAdminOnly
	if publishAdminOnly {
		log.Printf("aihub: %s=admin: only an admin publishes workflows", RegistryPublishEnv)
	}
	srv.Admin.BackupKeep = fl.backupKeep
	if fl.feedbackProject != "" {
		if err := srv.EnableFeedback(fl.feedbackProject); err != nil {
			log.Fatalf("aihub: --feedback-project: %v", err)
		}
		log.Printf("aihub: feedback intake open, filing into project %s", fl.feedbackProject)
	}
	httpSrv := server.NewHTTPServer(fl.listen, srv)

	// Bind first, then migrate, then serve: a client connecting during the
	// one-time memory content migration waits in the listen backlog
	// instead of being refused, and no memory is served before its row
	// carries its content.
	ln, err := net.Listen("tcp", fl.listen)
	if err != nil {
		log.Fatalf("aihub: listen: %v", err)
	}
	rep, err := srv.Mems.MigrateContent()
	if err != nil {
		log.Fatalf("aihub: memory content migration: %v", err)
	}
	logMigration(rep)

	// Converge an interrupted project delete: the per-WI bare git repos
	// a committed delete recorded (admin_audit.wi_ids) are removed here
	// when the request itself could not (a crash between the delete's
	// commit and the removal). Idempotent; errors are logged, never
	// fatal — the next start retries.
	srv.ReplayDeletedRepos()

	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
		<-sig
		log.Printf("aihub: shutting down")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutdownCtx)
	}()

	log.Printf("aihub: listening on %s (data-dir %s)", fl.listen, fl.dataDir)
	if err := httpSrv.Serve(ln); err != nil && err != http.ErrServerClosed {
		log.Fatalf("aihub: %v", err)
	}
	return 0
}

// logMigration logs one content migration pass: the counts always, the
// ids of every row that needed more than a copy.
func logMigration(rep memory.MigrateReport) {
	log.Printf("aihub: memory content migration: %d copied, %d adopted (file differed from content_sha), %d redact completed, %d missing, %d titles derived, in %s",
		rep.Copied, len(rep.Adopted), len(rep.Redacted), len(rep.Missing), rep.Titled, rep.Elapsed.Round(time.Millisecond))
	for _, l := range []struct {
		what string
		ids  []string
	}{{"adopted", rep.Adopted}, {"redact completed", rep.Redacted}, {"missing (not served)", rep.Missing}} {
		if len(l.ids) > 0 {
			log.Printf("aihub: memory content migration: %s: %s", l.what, strings.Join(l.ids, " "))
		}
	}
}

// bootstrapKeyFile is the data-dir file a fresh install writes the
// bootstrap admin's plaintext api key to (0600).
const bootstrapKeyFile = "bootstrap-admin.key"

// bootstrapAdmin seeds the first admin identity on a fresh install and
// writes its plaintext api key to <dataDir>/bootstrap-admin.key (0600).
// The file is written before the seed commits, so a failed write seeds
// nothing and the next start retries. Returns the key file path when it
// seeded one, "" otherwise.
func bootstrapAdmin(db *core.DB, dataDir string) string {
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n); err != nil || n > 0 {
		return ""
	}
	const uid = "usr_root"
	keyID, err := core.NewID("key_")
	if err != nil {
		log.Fatalf("aihub: bootstrap: %v", err)
	}
	plain, err := core.NewSecret(24)
	if err != nil {
		log.Fatalf("aihub: bootstrap: %v", err)
	}
	sum := sha256.Sum256([]byte(plain))
	tx, err := db.Begin()
	if err != nil {
		log.Fatalf("aihub: bootstrap: %v", err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`INSERT INTO users(id, display_name, email, kind, role, created_at)
		VALUES (?1,'bootstrap admin','root@localhost','human','admin',?2)`, uid, core.Now()); err != nil {
		log.Fatalf("aihub: bootstrap: %v", err)
	}
	if _, err := tx.Exec(`INSERT INTO api_keys(id, user_id, project_id, name, key_hash, created_at)
		VALUES (?1,?2,NULL,'bootstrap',?3,?4)`, keyID, uid, hex.EncodeToString(sum[:]), core.Now()); err != nil {
		log.Fatalf("aihub: bootstrap: %v", err)
	}
	path := filepath.Join(dataDir, bootstrapKeyFile)
	if err := writeKeyFile(path, plain); err != nil {
		log.Fatalf("aihub: bootstrap: write %s: %v", path, err)
	}
	if err := tx.Commit(); err != nil {
		_ = os.Remove(path)
		log.Fatalf("aihub: bootstrap: %v", err)
	}
	return path
}

// writeKeyFile writes key to a fresh 0600 file at path (a leftover file
// from an earlier, uncommitted bootstrap is replaced, never reused).
func writeKeyFile(path, key string) error {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.WriteString(key + "\n"); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}
