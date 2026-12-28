// Package atomicfile is the one crash-safe way to replace a file.
package atomicfile

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// ErrDirSync: the file was replaced, but the fsync of its directory could not
// confirm the rename is durable.
var ErrDirSync = errors.New("atomicfile: rename committed but directory fsync failed")

// Write creates the parent directory, writes and fsyncs a temp file beside path,
// renames it over path and fsyncs the directory. On ErrDirSync the file may already
// be replaced: its on-disk state is uncertain, not unchanged.
func Write(path string, data []byte, perm os.FileMode) error {
	return WriteHooked(path, data, perm, nil, nil)
}

// WriteHooked runs beforeRename after the temp file is fsynced and closed, and
// afterRename right after the rename, before the directory fsync: crash points for
// the config writer.
func WriteHooked(path string, data []byte, perm os.FileMode, beforeRename, afterRename func()) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	fail := func(err error) error {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Chmod(perm); err != nil {
		return fail(err)
	}
	if _, err := f.Write(data); err != nil {
		return fail(err)
	}
	if err := f.Sync(); err != nil {
		return fail(err)
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	if beforeRename != nil {
		beforeRename()
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	if afterRename != nil {
		afterRename()
	}
	df, err := os.Open(dir)
	if err != nil {
		return fmt.Errorf("%w: open dir: %v", ErrDirSync, err)
	}
	defer df.Close()
	if err := df.Sync(); err != nil {
		return fmt.Errorf("%w: %v", ErrDirSync, err)
	}
	return nil
}
