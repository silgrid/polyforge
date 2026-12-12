package aihub

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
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
	marker := filepath.Join(dataDir, runningFile)
	if _, err := os.Stat(marker); err == nil {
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

// A failed drain or close is not a clean stop: the marker stays so the next
// start checks the store.
func endBuiltInRun(dataDir string, drainErr, closeErr error) error {
	if err := errors.Join(drainErr, closeErr); err != nil {
		log.Printf("aihub: unclean stop, running marker kept: %v", err)
		return nil
	}
	if err := os.Remove(filepath.Join(dataDir, runningFile)); err != nil {
		return err
	}
	return syncDir(dataDir)
}
