// Package git is the aihub git surface: one bare repo per work item, the
// git-http-backend proxy in front of them and their pre-receive hook. All git
// access goes through the real git binary.
package git

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"github.com/silgrid/polyforge/internal/common/capsule"
)

// CredentialChecker validates a Basic pair: the username is the work item id and
// the password its current session secret.
type CredentialChecker interface {
	CheckSessionCredential(wiID, username, secret string) error
}

type Manager struct {
	DataDir      string
	Root         string // <data>/git
	MaxBlobBytes int64  // pre-receive blob limit
	// MaxTaskBlobBytes is the blob limit for the refs/pf-task/* and
	// refs/pf-wip/* refs.
	MaxTaskBlobBytes int64
	// MaxGitRequestBodyBytes caps every smart-HTTP request body. A field only
	// so that tests can lower it.
	MaxGitRequestBodyBytes int64

	checker CredentialChecker

	mu    sync.Mutex
	known map[string]bool // work items whose bare repo and hook this process ensured
}

func NewManager(dataDir string, checker CredentialChecker) (*Manager, error) {
	root := filepath.Join(dataDir, "git")
	if err := os.MkdirAll(root, 0o750); err != nil {
		return nil, fmt.Errorf("git: create git root: %w", err)
	}
	return &Manager{
		DataDir:                dataDir,
		Root:                   root,
		MaxBlobBytes:           capsule.MaxBlobBytes,
		MaxTaskBlobBytes:       capsule.MaxTaskBlobBytes,
		MaxGitRequestBodyBytes: capsule.MaxGitRequestBodyBytes,
		checker:                checker,
		known:                  map[string]bool{},
	}, nil
}

func (m *Manager) RepoDir(wiID string) string {
	return filepath.Join(m.Root, wiID+".git")
}

func git(dir string, env []string, args ...string) (string, error) {
	cmd := exec.Command("git", args...)
	if env != nil {
		cmd.Env = env
	}
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg == "" {
			msg = err.Error()
		}
		return string(out), fmt.Errorf("git %s: %s", strings.Join(args, " "), msg)
	}
	return string(out), nil
}

// EnsureBare creates a work item's bare repo and installs its hook. Every step
// is idempotent and re-runs once per process, so a repo from before a restart,
// or one a crash left half-initialized, gets this build's configuration.
func (m *Manager) EnsureBare(wiID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.known[wiID] {
		return nil
	}
	dir := m.RepoDir(wiID)
	if _, err := git(m.Root, nil, "init", "--bare", dir); err != nil {
		return err
	}
	if _, err := git(dir, nil, "config", "core.hooksPath", "hooks"); err != nil {
		return err
	}
	// The daemon pushes a task repo's commits with the upstream history cut off
	// (a shallow push), which the receiving side refuses by default.
	if _, err := git(dir, nil, "config", "receive.shallowUpdate", "true"); err != nil {
		return err
	}
	if _, err := git(dir, nil, "symbolic-ref", "HEAD", "refs/heads/main"); err != nil {
		return err
	}
	if err := writeHook(filepath.Join(dir, "hooks", "pre-receive"), m.MaxBlobBytes, m.MaxTaskBlobBytes); err != nil {
		return err
	}
	m.known[wiID] = true
	return nil
}
