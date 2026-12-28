package server

import (
	"encoding/json"
	"net/http"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

const releaseBundle = "release"

func errReleaseNeedsConfirm(what string) error {
	return core.Fail(api.ErrCoreConflict, "RELEASE_NEEDS_CONFIRM",
		"%s: the release lane is bound only by a maintainer's release confirmation, a PATCH binding it together with the transition needs_owner → ready (pf file release confirm)", what)
}

func releaseCreateDoor(bundle *string) error {
	if bundle != nil && *bundle == releaseBundle {
		return errReleaseNeedsConfirm("a work item cannot be filed on the release lane")
	}
	return nil
}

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
			return false, nil
		}
	}
	if move != nil {
		return releaseMoveDoor(g, move.From, move.To)
	}
	return false, nil
}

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
