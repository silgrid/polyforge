package server

// release.go — binding the shipped release lane is a maintainer's release
// confirmation. A version ticket stays unbound through its prepare phase,
// so nothing claims or submits it before the confirmation, and a rollback
// to a hub that knows no such rule finds an unbound ticket it never runs.
// The confirmation is one PATCH: bundle_name "release" with the transition
// needs_owner → ready, under the approval gate (maintainer or admin).
// A step agent reaches none of this: it holds no AIHub key.

import (
	"encoding/json"
	"net/http"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// releaseBundle is the shipped release lane's name; a copy of the lane
// under another name is not guarded here.
const releaseBundle = "release"

func errReleaseNeedsConfirm(what string) error {
	return core.Fail(api.ErrCoreConflict, "RELEASE_NEEDS_CONFIRM",
		"%s: the release lane is bound only by a maintainer's release confirmation, a PATCH binding it together with the transition needs_owner → ready (pf file release confirm)", what)
}

// releaseCreateDoor: no work item is filed bound to the release lane.
func releaseCreateDoor(bundle *string) error {
	if bundle != nil && *bundle == releaseBundle {
		return errReleaseNeedsConfirm("a work item cannot be filed on the release lane")
	}
	return nil
}

// releaseMoveDoor judges a status move of a work item bound to the release
// lane: into ready it is an approval (only from needs_owner or parked), back
// into the prepare phase it is refused — a bound version ticket only moves
// on, or is canceled. approve reports whether the move needs the approval
// gate.
func releaseMoveDoor(g *wiGrant, from, to string) (approve bool, err error) {
	if g.bundle != releaseBundle {
		return false, nil
	}
	switch to {
	case api.StatusReady:
		if from != api.StatusNeedsOwner && from != api.StatusParked {
			return false, errReleaseNeedsConfirm("a release work item reaches ready from needs_owner or parked only")
		}
		return true, nil
	case api.StatusDraft, api.StatusNeedsOwner:
		return false, core.Fail(api.ErrCoreConflict, "RELEASE_BOUND",
			"a work item bound to the release lane does not go back to %s: resume it to ready or cancel it", to)
	}
	return false, nil
}

// releasePatchDoor judges a PATCH: binding the release lane must carry the
// transition needs_owner → ready (and is an approval); a transition on an
// already bound work item is judged as a move.
func releasePatchDoor(g *wiGrant, fields map[string]json.RawMessage) (approve bool, err error) {
	var move *api.TransitionRequest
	if raw, ok := fields["transition"]; ok {
		var tr api.TransitionRequest
		if json.Unmarshal(raw, &tr) == nil {
			move = &tr
		}
	}
	if raw, ok := fields["bundle_name"]; ok {
		var name *string
		if json.Unmarshal(raw, &name) == nil && name != nil && *name == releaseBundle && g.bundle != releaseBundle {
			if move == nil || move.From != api.StatusNeedsOwner || move.To != api.StatusReady {
				return false, errReleaseNeedsConfirm("binding the release lane")
			}
			return true, nil
		}
		if name == nil || *name != releaseBundle {
			// unbinding or rebinding elsewhere: the R2 window judges it
			return false, nil
		}
	}
	if move != nil {
		return releaseMoveDoor(g, move.From, move.To)
	}
	return false, nil
}

// hWaiveKnownRed: a project maintainer or an admin waives the known red a
// fix ticket carries (core.WaiveKnownRed); a member of lower role gets
// AUTH-403, a caller who does not read the work item the missing answer.
func (s *Server) hWaiveKnownRed(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireMaintainer("waiving a known red"); err != nil {
		return err
	}
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return err
	}
	var req api.KnownRedWaive
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	wi, err := s.WIs.WaiveKnownRed(g.id, idn.UserID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wi)
}
