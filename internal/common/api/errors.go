package api

import (
	"encoding/json"
	"strconv"
)

// Error is the typed wire error; its HTTP status is the numeric suffix of the code.
type Error struct {
	Code   string          `json:"code"`
	Detail string          `json:"detail,omitempty"`
	Extra  json.RawMessage `json:"extra,omitempty"`
}

func (e *Error) Error() string {
	if e.Code == "" {
		return e.Detail
	}
	return e.Code + ": " + e.Detail
}

// HTTPStatus answers 500 for a code of another shape.
func (e *Error) HTTPStatus() int {
	if len(e.Code) < 4 || e.Code[len(e.Code)-4] != '-' {
		return 500
	}
	n, err := strconv.Atoi(e.Code[len(e.Code)-3:])
	if err != nil || n < 400 || n > 599 {
		return 500
	}
	return n
}

const (
	ErrCoreBadInput    = "CORE-400"
	ErrCoreForbidden   = "CORE-403"
	ErrCoreNotFound    = "CORE-404"
	ErrCoreConflict    = "CORE-409"
	ErrCoreGone        = "CORE-410"
	ErrCoreTooLarge    = "CORE-413" // text or artifact over the bound
	ErrCoreSecret      = "CORE-422" // secret-shaped message, nothing stored
	ErrCoreTooMany     = "CORE-429" // anti-flood cap
	ErrCoreUnsupported = "CORE-501" // holder lacks the capability
	ErrCoreUpstream    = "CORE-503" // holder did not answer within the deadline
	ErrCoreStaleHolder = "CORE-504" // holder heartbeat stale
	ErrCoreInternal    = "CORE-500"
	// The SQLite backup (VACUUM INTO) failed.
	ErrCoreStorage  = "CORE-507"
	ErrCoreLockHeld = "CORE-508"

	ErrMemBadInput    = "MEM-400"
	ErrMemForbidden   = "MEM-403"
	ErrMemNotFound    = "MEM-404"
	ErrMemConflict    = "MEM-409"
	ErrMemTooLarge    = "MEM-413"
	ErrMemUpstream    = "MEM-502"
	ErrMemUnavailable = "MEM-503"

	ErrAuthUnauthorized = "AUTH-401"
	ErrAuthForbidden    = "AUTH-403"

	// GIT: the git smart-HTTP proxy.
	ErrGitBadRequest   = "GIT-400" // smart-HTTP method/target mismatch at the proxy
	ErrGitUnauthorized = "GIT-401" // attempt-scoped credential rejected (stale-session fencing)
	ErrGitForbidden    = "GIT-403"
	ErrGitNotFound     = "GIT-404"
	ErrGitGitlink      = "GIT-412" // gitlink (mode 160000) in pushed tree
	ErrGitInternal     = "GIT-500"
	// DAEMON: the pf daemon's own surface.
	ErrDaemonBadInput  = "DAEMON-400"
	ErrDaemonForbidden = "DAEMON-403"
	ErrDaemonNotFound  = "DAEMON-404"
	// The work item's project is not in the machine's workspace mapping, so
	// there is no place for its capsule. Raised before anything is claimed or
	// created: the remedy is config, not a retry.
	ErrDaemonUnmappedProject = "DAEMON-412"
	// The workspace's .polyforge.yaml does not parse or breaks the schema.
	// Raised before the claim, so another machine may take the work item; the
	// remedy is fixing the file, not a retry.
	ErrDaemonWorkspaceYaml = "DAEMON-414"
	ErrDaemonConflict      = "DAEMON-409"
	ErrDaemonGone          = "DAEMON-410"
	ErrDaemonSpawnFail     = "DAEMON-507"
	ErrDaemonInternal      = "DAEMON-500"
	// The hub could not be reached (transport loss or a 5xx) before the
	// claim. Nothing was claimed; the caller retries.
	ErrDaemonHubUnavailable = "DAEMON-503"
	// The capsule clone failed for a work item with published progress, or
	// whose published state is unknown: a local init would restart the
	// workflow from step 1, so it is refused.
	ErrDaemonCapsuleClone = "DAEMON-516"
	// A parked work item continued without the capsule head its sealing
	// daemon recorded: the clone would be pre-park state.
	ErrDaemonSealedHeadMismatch = "DAEMON-518"
)
