// tsbridge's Host for the desktop: node state in plain files under <dir>/state (directory 0700, files 0600,
// written as a temp file and renamed into place, ids mangled so none escapes the directory), no netmon interface
// list (a desktop OS answers the netlink dump itself), state changes as "state" events, logs on stderr. Every key
// the node holds stays under <dir>.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
)

type fileHost struct {
	p *proto
	// mu guards dir; it is set by the "start" request and read from tsbridge's goroutines afterwards
	mu  sync.Mutex
	dir string
}

func newFileHost(p *proto) *fileHost { return &fileHost{p: p} }

func (h *fileHost) setDir(dir string) {
	h.mu.Lock()
	h.dir = dir
	h.mu.Unlock()
}

func (h *fileHost) dirOf() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.dir
}

// safe keeps the characters a file name can hold here, so a state id never leaves the state directory.
func safe(id string) string {
	b := []byte(id)
	for i, c := range b {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9':
		case c == '.' || c == '_' || c == '-':
		default:
			b[i] = '_'
		}
	}
	return string(b)
}

// ReadState returns the stored value or nil when absent (tsbridge maps an empty value to "no stored state").
func (h *fileHost) ReadState(id string) ([]byte, error) {
	dir := h.dirOf()
	if dir == "" {
		return nil, errors.New("tsnode: no state directory before start")
	}
	b, err := os.ReadFile(filepath.Join(dir, "state", safe(id)))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	return b, err
}

func (h *fileHost) WriteState(id string, data []byte) error {
	dir := h.dirOf()
	if dir == "" {
		return errors.New("tsnode: no state directory before start")
	}
	sd := filepath.Join(dir, "state")
	if err := os.MkdirAll(sd, 0o700); err != nil {
		return err
	}
	// a fresh file, then rename into place: a crash mid-write never leaves a half-written state behind
	f, err := os.CreateTemp(sd, ".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	if _, err := f.Write(data); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, filepath.Join(sd, safe(id)))
}

// InterfacesJSON is empty: the desktop does not provide the mobile interface list (the registration lives behind
// tsbridge's android/ios build tag).
func (h *fileHost) InterfacesJSON() string { return "" }

// OnState emits the "state" event; the info JSON passes through as an object, not a string.
func (h *fileHost) OnState(state, authURL, infoJSON string) {
	info := json.RawMessage("{}")
	if json.Valid([]byte(infoJSON)) {
		info = json.RawMessage(infoJSON)
	}
	h.p.write(stateEvent{Type: "state", State: state, AuthURL: authURL, Info: info})
}

// Log writes to stderr; stdout is the protocol.
func (h *fileHost) Log(line string) { logf("%s", line) }

func logf(format string, a ...any) {
	fmt.Fprintf(os.Stderr, "tsnode: "+format+"\n", a...)
}
