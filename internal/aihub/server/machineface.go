package server

import (
	"bytes"
	"crypto/ed25519"
	"database/sql"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

type machineAuth struct {
	MachineID  string
	OperatorID string
}

type machineHandler func(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error

// With one bucket per machine, traffic another member induces could fill the quota the heartbeat needs and push a holder
// stale.
type replayLane string

const (
	laneHeartbeat     replayLane = "heartbeat"
	laneInbox         replayLane = "inbox"
	laneAnswer        replayLane = "answer"
	laneQuery         replayLane = "query"
	laneAttrs         replayLane = "attrs"
	laneCreate        replayLane = "create"
	laneNotes         replayLane = "notes"
	laneFollowups     replayLane = "followups"
	laneRunSummary    replayLane = "run-summary"
	laneAnalysisFacts replayLane = "analysis-facts"
	laneAgents        replayLane = "agents"
	laneMail          replayLane = "mail"
	laneReceipts      replayLane = "receipts"
	laneLeasePoll     replayLane = "lease-poll"
	laneLeaseManage   replayLane = "lease-manage"
)

func replayBucket(machineID string, lane replayLane) string {
	return machineID + "\n" + string(lane)
}

func replayBucketScoped(machineID string, lane replayLane, scope string) string {
	if scope == "" {
		return replayBucket(machineID, lane)
	}
	return machineID + "\n" + string(lane) + "\n" + scope
}

type replayScope func(*http.Request, []byte) string

func (s *Server) signedMachine(lane replayLane, next machineHandler) http.HandlerFunc {
	return s.signedMachineScoped(lane, nil, next)
}

func (s *Server) signedMachineScoped(lane replayLane, scope replayScope, next machineHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		idn, err := s.authenticate(r)
		if err == nil {
			var m machineAuth
			m, err = s.verifyMachine(r, idn, lane, scope)
			if err == nil {
				err = next(w, r, idn, m)
			}
		}
		if err != nil {
			writeErr(w, err)
		}
	}
}

func (s *Server) verifyMachine(r *http.Request, idn *identity, lane replayLane, scope replayScope) (machineAuth, error) {
	machineID := strings.TrimSpace(r.Header.Get(machinesign.HeaderMachineID))
	tsRaw := strings.TrimSpace(r.Header.Get(machinesign.HeaderTimestamp))
	sig := strings.TrimSpace(r.Header.Get(machinesign.HeaderSignature))
	nonce := strings.TrimSpace(r.Header.Get(machinesign.HeaderNonce))
	if machineID == "" || tsRaw == "" || nonce == "" || sig == "" {
		return machineAuth{}, core.Fail(api.ErrAuthUnauthorized, "", "signed machine request required (X-PF-Machine-ID, X-PF-Timestamp, X-PF-Nonce, X-PF-Signature)")
	}
	ts, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil {
		return machineAuth{}, core.Fail(api.ErrAuthUnauthorized, "", "invalid X-PF-Timestamp")
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 16<<20))
	if err != nil {
		return machineAuth{}, core.Fail(api.ErrAuthUnauthorized, "", "unreadable request body")
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	var pubB64, operatorID string
	err = s.DB.QueryRow(`SELECT COALESCE(public_key,''), COALESCE(operator_id,'') FROM machines WHERE id=?1`,
		machineID).Scan(&pubB64, &operatorID)
	if errors.Is(err, sql.ErrNoRows) {
		return machineAuth{}, core.Fail(api.ErrAuthUnauthorized, "", "machine %s is not registered", machineID)
	}
	if err != nil {
		return machineAuth{}, err
	}
	if pubB64 == "" {
		return machineAuth{}, core.Fail(api.ErrAuthUnauthorized, "", "machine %s has no bound public key", machineID)
	}
	pub, err := base64.StdEncoding.DecodeString(pubB64)
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return machineAuth{}, core.Fail(api.ErrAuthUnauthorized, "", "machine %s public key is unreadable", machineID)
	}
	if !machinesign.Verify(ed25519.PublicKey(pub), time.Now(), r.Method, r.URL.Path, body, ts, machineID, nonce, sig, nil) {
		return machineAuth{}, core.Fail(api.ErrAuthUnauthorized, "", "machine signature is missing, invalid, or out of the ±%d s window", machinesign.Window)
	}
	// Before the replay check: a caller that does not speak for the machine gets AUTH-403 even when replaying that
	// machine's signature.
	if operatorID == "" || idn.UserID != operatorID {
		return machineAuth{}, core.Fail(api.ErrAuthForbidden, "", "the Bearer user does not speak for machine %s", machineID)
	}
	bucketScope := ""
	if scope != nil {
		bucketScope = scope(r, body)
	}
	if err := replayVerdict(s.replay.Check(time.Now(), replayBucketScoped(machineID, lane, bucketScope), nonce), machineID, lane, "machine signature replayed"); err != nil {
		return machineAuth{}, err
	}
	return machineAuth{MachineID: machineID, OperatorID: operatorID}, nil
}

func replayVerdict(v machinesign.ReplayVerdict, machineID string, lane replayLane, replayDetail string) error {
	switch v {
	case machinesign.ReplayDuplicate:
		return core.Fail(api.ErrAuthUnauthorized, "", "%s", replayDetail)
	case machinesign.ReplayOverQuota:
		ttl := int(machinesign.ReplayTTL / time.Second)
		return core.Fail(api.ErrCoreTooMany, "",
			"machine %s filled its %s anti-replay quota (%d live signatures per machine id per lane, %d s TTL); its own oldest entries expire within %d s",
			machineID, lane, machinesign.ReplayQuota, ttl, ttl)
	}
	return nil
}

// The replay cache is in memory, so an aihub restart reopens one ±300 s window.
func (s *Server) heartbeatProof(r *http.Request, body []byte, req core.MachineHeartbeat, idn *identity) (core.HeartbeatProof, error) {
	machineID := strings.TrimSpace(r.Header.Get(machinesign.HeaderMachineID))
	tsRaw := strings.TrimSpace(r.Header.Get(machinesign.HeaderTimestamp))
	sig := strings.TrimSpace(r.Header.Get(machinesign.HeaderSignature))
	nonce := strings.TrimSpace(r.Header.Get(machinesign.HeaderNonce))
	if machineID == "" || tsRaw == "" || nonce == "" || sig == "" {
		return core.HeartbeatProof{}, core.Fail(api.ErrAuthUnauthorized, "",
			"signed heartbeat required (X-PF-Machine-ID, X-PF-Timestamp, X-PF-Nonce, X-PF-Signature)")
	}
	if machineID != req.MachineID {
		return core.HeartbeatProof{}, core.Fail(api.ErrAuthUnauthorized, "",
			"X-PF-Machine-ID %q does not match the body's machine_id %q", machineID, req.MachineID)
	}
	ts, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil {
		return core.HeartbeatProof{}, core.Fail(api.ErrAuthUnauthorized, "", "invalid X-PF-Timestamp")
	}
	expected := req.PublicKey
	if expected == "" {
		var bound string
		err := s.DB.QueryRow(`SELECT COALESCE(public_key,'') FROM machines WHERE id=?1`, machineID).Scan(&bound)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return core.HeartbeatProof{}, err
		}
		expected = bound
	}
	if expected == "" {
		return core.HeartbeatProof{}, core.Fail(api.ErrAuthUnauthorized, "",
			"machine %q presents no public key and has no bound one; a registration and a first bind present the key that signs the beat", machineID)
	}
	pub, err := base64.StdEncoding.DecodeString(expected)
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return core.HeartbeatProof{}, core.Fail(api.ErrAuthUnauthorized, "", "machine %q public key is unreadable", machineID)
	}
	now := time.Now()
	if !machinesign.Verify(ed25519.PublicKey(pub), now, r.Method, r.URL.Path, body, ts, machineID, nonce, sig, nil) {
		return core.HeartbeatProof{}, core.Fail(api.ErrAuthUnauthorized, "",
			"machine heartbeat signature is missing, invalid, or out of the ±%d s window", machinesign.Window)
	}
	// The replay key is recorded at the accepted write, not here: the same signed bytes may be retried.
	return core.HeartbeatProof{CallerID: idn.UserID, KeyB64: expected,
		Commit: func() error {
			return replayVerdict(s.replay.Check(time.Now(), replayBucket(machineID, laneHeartbeat), nonce),
				machineID, laneHeartbeat, "machine heartbeat signature replayed")
		}}, nil
}
