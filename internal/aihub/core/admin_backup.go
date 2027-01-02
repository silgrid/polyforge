package core

import (
	"errors"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

func sanitizeFilename(s string) string {
	out := make([]rune, 0, len(s))
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '.' {
			out = append(out, r)
		} else {
			out = append(out, '_')
		}
	}
	return string(out)
}

func (m *AdminManager) Backup(dataDir string) (string, error) {
	if dataDir == "" {
		return "", Fail(api.ErrCoreInternal, "", "backup: data dir not configured")
	}
	m.backupMu.Lock()
	defer m.backupMu.Unlock()
	dir := filepath.Join(dataDir, "backups")
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", err
	}
	name := sanitizeFilename("aihub-" + Now() + ".db")
	target := filepath.Join(dir, name)
	if _, err := m.db.Exec(`VACUUM INTO ?1`, target); err != nil {
		return "", Fail(api.ErrCoreStorage, "", "vacuum into %s: %v", target, err)
	}
	keep := m.BackupKeep
	if keep < 1 {
		keep = DefaultBackupKeep
	}
	if err := pruneBackups(dir, name, keep); err != nil {
		log.Printf("aihub: backup %s written; removing the older snapshots: %v (the next backup retries)", name, err)
	}
	return name, nil
}

var backupNameRe = regexp.MustCompile(`^aihub-(\d{4}-\d{2}-\d{2}T\d{2}_\d{2}_\d{2}(?:\.\d+)?Z)\.db$`)

func backupTime(name string) (at time.Time, ok bool) {
	sub := backupNameRe.FindStringSubmatch(name)
	if sub == nil {
		return time.Time{}, false
	}
	at, err := time.Parse(time.RFC3339Nano, strings.ReplaceAll(sub[1], "_", ":"))
	return at, err == nil
}

func pruneBackups(dir, justWritten string, keep int) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	type snapshot struct {
		name string
		at   time.Time
	}
	var older []snapshot
	for _, e := range entries {
		if e.Name() == justWritten || !e.Type().IsRegular() {
			continue
		}
		if at, ok := backupTime(e.Name()); ok {
			older = append(older, snapshot{e.Name(), at})
		}
	}
	sort.Slice(older, func(a, b int) bool {
		if !older[a].at.Equal(older[b].at) {
			return older[a].at.After(older[b].at)
		}
		return older[a].name > older[b].name
	})
	var errs []error
	for i, s := range older {
		if i < keep-1 {
			continue
		}
		if err := os.Remove(filepath.Join(dir, s.name)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
