// Package machinesign is the one signing scheme of machine requests: Ed25519 over
//
//	METHOD\nPATH\nsha256hex(body)\nTIMESTAMP\nMACHINE_ID\nNONCE
//
// The nonce makes two identical requests in one second differ (Ed25519 is
// deterministic). Without X-PF-Nonce it is the five-line form (no trailing newline),
// kept only while hosts older than their AIHub may sign with it. PATH is the URL
// path only: query parameters are not covered by the signature.
package machinesign

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	HeaderMachineID = "X-PF-Machine-ID"
	HeaderTimestamp = "X-PF-Timestamp"
	HeaderSignature = "X-PF-Signature"
	HeaderNonce     = "X-PF-Nonce"
)

// NonceLen counts lowercase hex characters (16 bytes).
const NonceLen = 32

// Window is the accepted clock skew in seconds, either direction.
const Window = 300

// Per-bucket quota and entry TTL. aihub keys a bucket by machine id and signed-route
// lane, so traffic another member can induce (answers to its queries, inbox wakes)
// never uses up the heartbeat's quota. A correct daemon beats at most 11 times per
// TTL; only about 0.85 signed requests a second on one route class for a whole TTL
// is refused (CORE-429), and it recovers by itself: a refused request records
// nothing. An entry is about 300 B, a full bucket about 150 KiB. There is no global
// cap: that is the price of never evicting an unexpired entry.
const (
	ReplayQuota = 512
	ReplayTTL   = 600 * time.Second
)

// Canonical with an empty nonce builds the five-line form.
func Canonical(method, path string, body []byte, timestamp int64, machineID, nonce string) string {
	sum := sha256.Sum256(body)
	s := method + "\n" + path + "\n" + hex.EncodeToString(sum[:]) + "\n" +
		strconv.FormatInt(timestamp, 10) + "\n" + machineID
	if nonce != "" {
		s += "\n" + nonce
	}
	return s
}

func Sign(key ed25519.PrivateKey, method, path string, body []byte, timestamp int64, machineID, nonce string) string {
	return hex.EncodeToString(ed25519.Sign(key, []byte(Canonical(method, path, body, timestamp, machineID, nonce))))
}

func NewNonce() string {
	var b [NonceLen / 2]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("machinesign: no randomness: " + err.Error())
	}
	return hex.EncodeToString(b[:])
}

// ValidNonce takes one spelling per value, so the cache key is exact.
func ValidNonce(n string) bool {
	if len(n) != NonceLen {
		return false
	}
	for i := 0; i < len(n); i++ {
		c := n[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// ReplayKey is the nonce, else (the five-line form) the signature in lowercase hex:
// Verify accepts any case and surrounding space, so every spelling of one signature
// must be one entry. The prefixes keep the two kinds apart.
func ReplayKey(signatureHex, nonce string) string {
	if nonce != "" {
		return "nonce:" + nonce
	}
	return "sig:" + strings.ToLower(strings.TrimSpace(signatureHex))
}

func VerifyTimestamp(now time.Time, timestamp int64) bool {
	delta := now.Unix() - timestamp
	if delta < 0 {
		delta = -delta
	}
	return delta <= Window
}

// Verify records in the bucket named by the machine id itself when replay is not
// nil; aihub passes nil and records in its machine and lane bucket only after
// authorization (server/machineface.go).
func Verify(publicKey ed25519.PublicKey, now time.Time, method, path string, body []byte, timestamp int64, machineID, nonce, signatureHex string, replay *ReplayCache) bool {
	if !VerifyTimestamp(now, timestamp) {
		return false
	}
	if nonce != "" && !ValidNonce(nonce) {
		return false
	}
	sig, err := hex.DecodeString(strings.TrimSpace(signatureHex))
	if err != nil || len(sig) != ed25519.SignatureSize {
		return false
	}
	if !ed25519.Verify(publicKey, []byte(Canonical(method, path, body, timestamp, machineID, nonce)), sig) {
		return false
	}
	if replay != nil && replay.Check(now, machineID, ReplayKey(signatureHex, nonce)) != ReplayFresh {
		return false
	}
	return true
}

type ReplayVerdict int

const (
	ReplayFresh     ReplayVerdict = iota // recorded
	ReplayDuplicate                      // a verbatim repeat
	ReplayOverQuota                      // the bucket is full; not recorded
)

// ReplayCache keeps one bucket per key, so one bucket's flood never flushes another's entry.
type ReplayCache struct {
	mu    sync.Mutex
	seen  map[string]map[string]time.Time
	quota int
	ttl   time.Duration
	// lastSweep is when every bucket was last pruned.
	lastSweep time.Time
}

func NewReplayCache() *ReplayCache {
	return newReplayCache(ReplayQuota, ReplayTTL)
}

func newReplayCache(quota int, ttl time.Duration) *ReplayCache {
	if quota <= 0 {
		quota = ReplayQuota
	}
	if ttl <= 0 {
		ttl = ReplayTTL
	}
	return &ReplayCache{seen: map[string]map[string]time.Time{}, quota: quota, ttl: ttl}
}

// Check records key when fresh. An unexpired entry is never evicted. Every check
// prunes its own bucket; the others are swept at most once per TTL, so a request
// does not pay for every bucket and an idle machine's expired entries still go.
func (c *ReplayCache) Check(now time.Time, bucket, key string) ReplayVerdict {
	c.mu.Lock()
	defer c.mu.Unlock()
	cutoff := now.Add(-c.ttl)
	if !now.Before(c.lastSweep.Add(c.ttl)) {
		for id := range c.seen {
			c.pruneLocked(id, cutoff)
		}
		c.lastSweep = now
	} else {
		c.pruneLocked(bucket, cutoff)
	}
	entries := c.seen[bucket]
	if _, ok := entries[key]; ok {
		return ReplayDuplicate
	}
	if len(entries) >= c.quota {
		return ReplayOverQuota
	}
	if entries == nil {
		entries = map[string]time.Time{}
		c.seen[bucket] = entries
	}
	entries[key] = now
	return ReplayFresh
}

// pruneLocked also drops a bucket that became empty. The caller holds c.mu.
func (c *ReplayCache) pruneLocked(bucket string, cutoff time.Time) {
	entries, ok := c.seen[bucket]
	if !ok {
		return
	}
	for sig, at := range entries {
		if at.Before(cutoff) {
			delete(entries, sig)
		}
	}
	if len(entries) == 0 {
		delete(c.seen, bucket)
	}
}

func Describe(method, path, machineID string) string {
	return fmt.Sprintf("%s %s machine=%s", method, path, machineID)
}
