// The nonce makes two identical requests in one second differ: Ed25519 is deterministic. Query parameters are not
// covered by the signature.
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

const NonceLen = 32

const Window = 300

const (
	ReplayQuota = 512
	ReplayTTL   = 600 * time.Second
)

func Canonical(method, path string, body []byte, timestamp int64, machineID, nonce string) string {
	sum := sha256.Sum256(body)
	return method + "\n" + path + "\n" + hex.EncodeToString(sum[:]) + "\n" +
		strconv.FormatInt(timestamp, 10) + "\n" + machineID + "\n" + nonce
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

func VerifyTimestamp(now time.Time, timestamp int64) bool {
	delta := now.Unix() - timestamp
	if delta < 0 {
		delta = -delta
	}
	return delta <= Window
}

func Verify(publicKey ed25519.PublicKey, now time.Time, method, path string, body []byte, timestamp int64, machineID, nonce, signatureHex string, replay *ReplayCache) bool {
	if !VerifyTimestamp(now, timestamp) {
		return false
	}
	if !ValidNonce(nonce) {
		return false
	}
	sig, err := hex.DecodeString(strings.TrimSpace(signatureHex))
	if err != nil || len(sig) != ed25519.SignatureSize {
		return false
	}
	if !ed25519.Verify(publicKey, []byte(Canonical(method, path, body, timestamp, machineID, nonce)), sig) {
		return false
	}
	if replay != nil && replay.Check(now, machineID, nonce) != ReplayFresh {
		return false
	}
	return true
}

type ReplayVerdict int

const (
	ReplayFresh ReplayVerdict = iota
	ReplayDuplicate
	ReplayOverQuota
)

type ReplayCache struct {
	mu        sync.Mutex
	seen      map[string]map[string]time.Time
	quota     int
	ttl       time.Duration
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

// An unexpired entry is never evicted.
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
