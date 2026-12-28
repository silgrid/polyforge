package api

import (
	"encoding/json"
	"strconv"
)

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
	ErrCoreTooLarge    = "CORE-413"
	ErrCoreSecret      = "CORE-422"
	ErrCoreTooMany     = "CORE-429"
	ErrCoreUnsupported = "CORE-501"
	ErrCoreUpstream    = "CORE-503"
	ErrCoreStaleHolder = "CORE-504"
	ErrCoreInternal    = "CORE-500"
	ErrCoreStorage     = "CORE-507"
	ErrCoreLockHeld    = "CORE-508"

	ErrMemBadInput    = "MEM-400"
	ErrMemForbidden   = "MEM-403"
	ErrMemNotFound    = "MEM-404"
	ErrMemConflict    = "MEM-409"
	ErrMemTooLarge    = "MEM-413"
	ErrMemUpstream    = "MEM-502"
	ErrMemUnavailable = "MEM-503"

	ErrAuthUnauthorized = "AUTH-401"
	ErrAuthForbidden    = "AUTH-403"

	ErrGitBadRequest            = "GIT-400"
	ErrGitUnauthorized          = "GIT-401"
	ErrGitForbidden             = "GIT-403"
	ErrGitNotFound              = "GIT-404"
	ErrGitGitlink               = "GIT-412"
	ErrGitInternal              = "GIT-500"
	ErrDaemonBadInput           = "DAEMON-400"
	ErrDaemonForbidden          = "DAEMON-403"
	ErrDaemonNotFound           = "DAEMON-404"
	ErrDaemonUnmappedProject    = "DAEMON-412"
	ErrDaemonWorkspaceYaml      = "DAEMON-414"
	ErrDaemonConflict           = "DAEMON-409"
	ErrDaemonGone               = "DAEMON-410"
	ErrDaemonSpawnFail          = "DAEMON-507"
	ErrDaemonInternal           = "DAEMON-500"
	ErrDaemonHubUnavailable     = "DAEMON-503"
	ErrDaemonCapsuleClone       = "DAEMON-516"
	ErrDaemonSealedHeadMismatch = "DAEMON-518"
)
