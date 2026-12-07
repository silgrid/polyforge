package server

// roles.go — the work-item decisions that turn on the caller's role
// (conformance/tables/wi-roles.json is the matrix; roles_matrix_test.go
// holds the hub to it).

import (
	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// TODO(STATE-MODEL): api.StatusNeedsOwner once the ten main states land.
const statusNeedsOwner = "needs_owner"

// transitionGate judges a prep transition (draft, needs_owner, ready
// among themselves). Leaving needs_owner answers the ticket's questions:
// the reporter's, a maintainer's or an admin's call, the reporter keeping
// it after leaving the project as on cancel. An approval (an AI-filed
// ticket allowed to start, a release confirmed) is a maintainer's or an
// admin's only. Every other move is a host's own prep work and needs
// only write access, as the station acts with its operator's key.
func (g *wiGrant) transitionGate(from string, approve bool) (basis string, err error) {
	if approve || from == statusNeedsOwner {
		if err := g.requireOwnerDecision(); err != nil {
			return "", err
		}
		switch {
		case g.admin:
			return api.BasisAdmin, nil
		case g.role == "maintainer":
			return api.BasisMaintainer, nil
		case approve:
			return "", core.Fail(api.ErrAuthForbidden, "", "an approval requires admin or project maintainer")
		case g.reporter:
			return api.BasisReporter, nil
		}
		return "", core.Fail(api.ErrAuthForbidden, "", "answering a work item's questions requires its reporter, a project maintainer or admin")
	}
	if err := g.requireWrite(); err != nil {
		return "", err
	}
	if g.admin {
		return api.BasisAdmin, nil
	}
	if g.role == "maintainer" {
		return api.BasisMaintainer, nil
	}
	return api.BasisWriter, nil
}
