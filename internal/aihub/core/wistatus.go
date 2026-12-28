package core

// The one judge of work item status transitions: every door that changes a
// status asks legalTransition, then writes with a guarded UPDATE (the status it
// read in the WHERE). The table must equal
// conformance/tables/wi-status.json; wistatus_test.go checks it.

import (
	"github.com/silgrid/polyforge/internal/common/api"
)

// A pair belongs to exactly one door: a door cannot borrow another's
// transition.
const (
	doorCreate       = "create"
	doorTransition   = "transition"
	doorClaim        = "claim"
	doorSessionEnd   = "session-end"
	doorAttach       = "session-attach"
	doorForceEnd     = "force-end-session"
	doorResumeParked = "resume-parked"
	doorCancel       = "cancel"
	doorWrap         = "wrap"
)

type statusPair struct{ from, to string }

// transitions maps every legal pair to its door; from "" is a create.
var transitions = map[statusPair]string{
	{"", api.StatusDraft}: doorCreate,
	{"", api.StatusReady}: doorCreate,

	{api.StatusDraft, api.StatusNeedsOwner}: doorTransition,
	{api.StatusNeedsOwner, api.StatusDraft}: doorTransition,
	{api.StatusDraft, api.StatusReady}:      doorTransition,
	{api.StatusNeedsOwner, api.StatusReady}: doorTransition,
	{api.StatusReady, api.StatusDraft}:      doorTransition,
	{api.StatusReady, api.StatusNeedsOwner}: doorTransition,

	{api.StatusReady, api.StatusRunning}: doorClaim,

	{api.StatusRunning, api.StatusPaused}:   doorSessionEnd,
	{api.StatusRunning, api.StatusWrapping}: doorSessionEnd,
	{api.StatusPaused, api.StatusWrapping}:  doorSessionEnd,
	{api.StatusWrapping, api.StatusDone}:    doorSessionEnd,
	{api.StatusRunning, api.StatusParked}:   doorSessionEnd,
	{api.StatusPaused, api.StatusParked}:    doorSessionEnd,
	{api.StatusWrapping, api.StatusParked}:  doorSessionEnd,
	{api.StatusRunning, api.StatusFailed}:   doorSessionEnd,
	{api.StatusPaused, api.StatusFailed}:    doorSessionEnd,
	{api.StatusWrapping, api.StatusFailed}:  doorSessionEnd,
	{api.StatusRunning, api.StatusDraft}:    doorSessionEnd,

	{api.StatusPaused, api.StatusRunning}: doorAttach,

	{api.StatusRunning, api.StatusReady}:  doorForceEnd,
	{api.StatusPaused, api.StatusReady}:   doorForceEnd,
	{api.StatusWrapping, api.StatusReady}: doorForceEnd,

	{api.StatusParked, api.StatusReady}: doorResumeParked,
	{api.StatusParked, api.StatusDraft}: doorResumeParked,

	{api.StatusDraft, api.StatusCanceled}:      doorCancel,
	{api.StatusNeedsOwner, api.StatusCanceled}: doorCancel,
	{api.StatusReady, api.StatusCanceled}:      doorCancel,
	{api.StatusPaused, api.StatusCanceled}:     doorCancel,
	{api.StatusParked, api.StatusCanceled}:     doorCancel,

	{api.StatusDraft, api.StatusDone}:      doorWrap,
	{api.StatusNeedsOwner, api.StatusDone}: doorWrap,
	{api.StatusReady, api.StatusDone}:      doorWrap,
	{api.StatusParked, api.StatusDone}:     doorWrap,
}

func legalTransition(door, from, to string) error {
	if transitions[statusPair{from, to}] == door {
		return nil
	}
	if from == "" {
		return Fail(api.ErrCoreConflict, "ILLEGAL_TRANSITION", "%s cannot file a work item as %s", door, to)
	}
	return Fail(api.ErrCoreConflict, "ILLEGAL_TRANSITION", "%s cannot move a work item from %s to %s", door, from, to)
}

// fromStatuses is the guarded UPDATE's WHERE set.
func fromStatuses(door, to string) []any {
	var out []any
	for _, s := range api.Statuses {
		if transitions[statusPair{s, to}] == door {
			out = append(out, s)
		}
	}
	return out
}

func isTerminal(status string) bool {
	switch status {
	case api.StatusDone, api.StatusFailed, api.StatusCanceled:
		return true
	}
	return false
}

func isHeldStatus(status string) bool {
	switch status {
	case api.StatusRunning, api.StatusPaused, api.StatusWrapping:
		return true
	}
	return false
}

const terminalSQL = `('done','failed','canceled')`
