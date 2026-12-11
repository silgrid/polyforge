package aihub

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/atomicfile"
)

const (
	// Only the native service opts in; the launcher still owns its own marker.
	builtInEnv      = "PF_AIHUB_BUILTIN"
	runningFile     = "running.json"
	startupCheckMax = 10 * time.Minute
)

// service.lock covers the check, marker and server so a restore cannot swap
// the checked files out before the server opens them.
func markBuiltInRun(dataDir string, timeout time.Duration) error {
	dbPath := filepath.Join(dataDir, dbFile)
	// Core's SQLite URI must name the same file whose directory we locked.
	if strings.ContainsAny(dbPath, "%?#") {
		return fmt.Errorf("built-in store path %q contains a SQLite URI delimiter", dbPath)
	}
	info, err := os.Lstat(dbPath)
	if err != nil {
		return fmt.Errorf("built-in store at %s: %w", dbPath, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("built-in store at %s is not a regular file", dbPath)
	}
	marker := filepath.Join(dataDir, runningFile)
	if info, err := os.Lstat(marker); err == nil {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("running marker at %s is not a regular file", marker)
		}
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		err := checkIntegrity(ctx, dbPath)
		cancel()
		switch {
		case err == nil:
			log.Printf("aihub-check-ok: %s (quick_check)", dbPath)
		case errors.Is(err, context.DeadlineExceeded):
			log.Printf("aihub-check-timeout: %s (continuing startup)", dbPath)
		default:
			return fmt.Errorf("startup quick_check: %w", err)
		}
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	return atomicfile.Write(marker, []byte("{}\n"), 0o600)
}

func clearBuiltInRun(dataDir string) error {
	if err := os.Remove(filepath.Join(dataDir, runningFile)); err != nil {
		return err
	}
	return syncDir(dataDir)
}
