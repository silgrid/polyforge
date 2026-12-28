package aihubclient

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/silgrid/polyforge/internal/common/api"
)

func (c *Client) AcquireLease(kind string, req api.LeaseAcquire) (*api.LeaseGrant, error) {
	req.Nonce = leaseNonce()
	return c.leasePost(kind, "acquire", req)
}

func (c *Client) RenewLease(kind string, req api.LeaseRenew) (*api.LeaseGrant, error) {
	req.Nonce = leaseNonce()
	return c.leasePost(kind, "renew", req)
}

func (c *Client) ReleaseLease(kind string, req api.LeaseRelease) (*api.LeaseGrant, error) {
	req.Nonce = leaseNonce()
	return c.leasePost(kind, "release", req)
}

func (c *Client) LookupLease(requestID, workItem string) (*api.LeaseGrant, error) {
	var out api.LeaseGrant
	path := "/api/v1/leases/requests/" + url.PathEscape(requestID) + "?work_item=" + url.QueryEscape(workItem)
	if err := c.SignedDo("GET", path, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func leaseNonce() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return ""
	}
	return hex.EncodeToString(b[:])
}

func (c *Client) leasePost(kind, verb string, body any) (*api.LeaseGrant, error) {
	var out api.LeaseGrant
	path := "/api/v1/leases/" + url.PathEscape(kind) + "/" + verb
	if err := c.SignedDo("POST", path, body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

type LeaseJournalEntry struct {
	RequestID string `json:"request_id"`
	Kind      string `json:"kind"`
	Key       string `json:"key"`
	WorkItem  string `json:"work_item"`
	Cycle     string `json:"cycle,omitempty"`
}

type LeaseJournal struct {
	path string
	mu   sync.Mutex
}

func NewLeaseJournal(path string) *LeaseJournal {
	return &LeaseJournal{path: path}
}

func (j *LeaseJournal) Add(e LeaseJournalEntry) error {
	if strings.TrimSpace(e.RequestID) == "" {
		return errors.New("aihubclient: lease journal entry carries no request id")
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	entries, err := j.read()
	if err != nil {
		return err
	}
	replaced := false
	for i := range entries {
		if entries[i].RequestID == e.RequestID {
			entries[i] = e
			replaced = true
			break
		}
	}
	if !replaced {
		entries = append(entries, e)
	}
	return j.write(entries)
}

func (j *LeaseJournal) Remove(requestID string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	entries, err := j.read()
	if err != nil {
		return err
	}
	kept := entries[:0]
	for _, e := range entries {
		if e.RequestID != requestID {
			kept = append(kept, e)
		}
	}
	return j.write(kept)
}

func (j *LeaseJournal) Entries() ([]LeaseJournalEntry, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.read()
}

func (j *LeaseJournal) read() ([]LeaseJournalEntry, error) {
	raw, err := os.ReadFile(j.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("aihubclient: read lease journal: %w", err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil, nil
	}
	var entries []LeaseJournalEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, fmt.Errorf("aihubclient: lease journal %s is not JSON: %w", j.path, err)
	}
	return entries, nil
}

func (j *LeaseJournal) write(entries []LeaseJournalEntry) error {
	if entries == nil {
		entries = []LeaseJournalEntry{}
	}
	raw, err := json.MarshalIndent(entries, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	dir := filepath.Dir(j.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("aihubclient: lease journal dir: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".lease-journal-*")
	if err != nil {
		return fmt.Errorf("aihubclient: lease journal temp: %w", err)
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, j.path)
}
