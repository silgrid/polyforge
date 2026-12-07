package core

// wistatus.go — the one judge of work-item status transitions. Every
// door that changes a status asks legalTransition first and then writes
// with a guarded UPDATE (the status it read in the WHERE), so a pair the
// table does not hold is never written, whatever the door. The table is
// conformance/tables/wi-status.json; wistatus_test.go holds the two equal.

import (
	"github.com/silgrid/polyforge/internal/common/api"
)

// The doors that move a status. A pair belongs to exactly one door: a
// door cannot borrow another's transition.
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

// legalTransition refuses a pair the table does not give door:
// CORE-409 ILLEGAL_TRANSITION, naming both statuses and the door.
func legalTransition(door, from, to string) error {
	if transitions[statusPair{from, to}] == door {
		return nil
	}
	if from == "" {
		return Fail(api.ErrCoreConflict, "ILLEGAL_TRANSITION", "%s cannot file a work item as %s", door, to)
	}
	return Fail(api.ErrCoreConflict, "ILLEGAL_TRANSITION", "%s cannot move a work item from %s to %s", door, from, to)
}

// fromStatuses answers the statuses door may move to `to`, in api.Statuses
// order — the guarded UPDATE's WHERE set.
func fromStatuses(door, to string) []any {
	var out []any
	for _, s := range api.Statuses {
		if transitions[statusPair{s, to}] == door {
			out = append(out, s)
		}
	}
	return out
}

// isTerminal answers whether status is a terminal one (done, canceled,
// failed): the row is read-only (CORE-410).
func isTerminal(status string) bool {
	switch status {
	case api.StatusDone, api.StatusFailed, api.StatusCanceled:
		return true
	}
	return false
}

// isHeldStatus answers whether status is one a live session holds.
func isHeldStatus(status string) bool {
	switch status {
	case api.StatusRunning, api.StatusPaused, api.StatusWrapping:
		return true
	}
	return false
}

// waitingOnFor answers the waiting_on a status implies: owner while the
// next move is a person's (needs_owner, parked), else none.
func waitingOnFor(status string) any {
	if status == api.StatusNeedsOwner || status == api.StatusParked {
		return "owner"
	}
	return nil
}

// terminalSQL is the terminal set as an SQL list, for queries that keep
// it inline.
const terminalSQL = `('done','failed','canceled')`
