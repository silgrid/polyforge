package server

import (
	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func (g *wiGrant) transitionGate(from string, approve bool) (basis string, err error) {
	if approve || from == api.StatusNeedsOwner {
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
