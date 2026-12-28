// Package aihub assembles the AIHub server: single-active, SQLite-backed, one HTTP
// port for the business face, the admin face and the git proxy.
//
// Entry-point reach: a human operator, the native service unit or the deployed
// container runs Main; it holds no aihub client credential, and step agents reach
// memory only through their station. The native server and the local store
// subcommands refuse step or task environments; the subcommands hold service.lock
// and open no listener.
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

// lockDataDir takes the exclusive single-active lock, held for the process lifetime.
//
// It finds or creates the data dir under the swap lock `pf aihub restore` holds
// around its renames, so an opener never sees the dir gone between them. A dir that
// is gone while D.restore exists is a restore killed halfway: it is refused
// aihub-restore-interrupted instead of becoming a new empty store.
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

// lockSwap is a flock on dataDir's parent directory, waited for and held only for a
// few syscalls, so stores that share a parent never wait on one another for long. A
// lock on the directory itself adds no file to the layout.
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

type Flags struct {
	dataDir     string
	listen      string
	janitorFreq time.Duration
	// backupKeep: how many aihub-<time>.db files backups/ keeps after each
	// POST /api/v1/admin/backup.
	backupKeep int
	// staleAfter: 5× the daemon's heartbeat default (60s); tune it to at least
	// 5× the -heartbeat-every the fleet runs with.
	staleAfter  time.Duration
	showVersion bool
}

// DefineFlags registers the only knobs the server has; its HTTP pressure bounds are
// deliberately constants (internal/aihub/server).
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
	return f
}

func Main(argv []string, stdin io.Reader, stdout, stderr io.Writer) int {
	// The local store subcommands have their own flag sets, so DefineFlags stays
	// exactly the server's knobs (pinned by test).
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

	builtIn := os.Getenv(builtInEnv) == "1"
	if builtIn {
		if err := refuseStepEnv("aihub built-in server"); err != nil {
			fmt.Fprintf(stderr, "pf %v\n", err)
			return 1
		}
	}

	release, err := lockDataDir(fl.dataDir)
	if err != nil {
		log.Fatalf("aihub: %v", err)
	}
	defer release()

	if err := schemaGate(fl.dataDir); err != nil {
		log.Fatalf("aihub: %v", err)
	}
	if builtIn {
		if err := markBuiltInRun(fl.dataDir, startupCheckMax); err != nil {
			log.Fatalf("aihub: %v", err)
		}
	} else if err := sharedStoreGate(fl.dataDir); err != nil {
		log.Fatalf("aihub: %v", err)
	}

	db, err := core.Open(fl.dataDir)
	if err != nil {
		log.Fatalf("aihub: open core: %v", err)
	}
	if !builtIn {
		if keyFile := bootstrapAdmin(db, fl.dataDir); keyFile != "" {
			log.Printf("aihub: fresh install: seeded bootstrap admin usr_root — its api key is in %s (0600; store it, then delete the file)", keyFile)
		}
	}

	gitMgr, err := git.NewManager(fl.dataDir, core.NewOwnerManager(db))
	if err != nil {
		log.Fatalf("aihub: git manager: %v", err)
	}

	jan := git.NewJanitor(gitMgr, fl.janitorFreq)
	jan.Start()

	srv := server.New(db, fl.dataDir, gitMgr)
	srv.StaleAfter = fl.staleAfter
	srv.Admin.BackupKeep = fl.backupKeep
	httpSrv := server.NewHTTPServer(fl.listen, srv)

	// Bind first, then migrate, then serve: a client connecting during the memory
	// content migration waits in the listen backlog instead of being refused, and no
	// memory is served before its row carries its content.
	ln, err := net.Listen("tcp", fl.listen)
	if err != nil {
		log.Fatalf("aihub: listen: %v", err)
	}
	rep, err := srv.Mems.MigrateContent()
	if err != nil {
		log.Fatalf("aihub: memory content migration: %v", err)
	}
	logMigration(rep)

	// Finish an interrupted project delete: remove the bare repos a committed delete
	// recorded (admin_audit.wi_ids) and a crash left behind. Idempotent; errors are
	// logged and the next start retries.
	srv.ReplayDeletedRepos()

	sweepCtx, stopSweep := context.WithCancel(context.Background())
	defer stopSweep()
	swept := make(chan struct{})
	go func() {
		defer close(swept)
		srv.SweepMail(sweepCtx)
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sig)
	shutdown := make(chan error, 1)
	go func() {
		<-sig
		log.Printf("aihub: shutting down")
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		shutdown <- httpSrv.Shutdown(ctx)
	}()

	log.Printf("aihub: listening on %s (data-dir %s)", fl.listen, fl.dataDir)
	if err := httpSrv.Serve(ln); err != http.ErrServerClosed {
		log.Fatalf("aihub: %v", err)
	}
	// Serve returns once the listener closes, not once requests drain.
	drainErr := <-shutdown
	jan.Stop()
	stopSweep()
	<-swept
	closeErr := db.Close()
	if builtIn {
		if err := endBuiltInRun(fl.dataDir, drainErr, closeErr); err != nil {
			log.Fatalf("aihub: clear running marker: %v", err)
		}
	}
	return 0
}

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

const bootstrapKeyFile = "bootstrap-admin.key"

// bootstrapAdmin seeds the first admin on a fresh install and answers the file its
// plaintext key landed in, "" when it seeded none. The file is written before the
// seed commits, so a failed write seeds nothing and the next start retries.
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

// writeKeyFile replaces a leftover file from an uncommitted bootstrap, never reuses it.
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
