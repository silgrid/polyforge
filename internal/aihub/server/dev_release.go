package server

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// Only trusted deployment wiring may enable this policy and pin a project ID.
// Request host, path and query are not deployment identity.
type devReleasePolicy struct {
	enabled   bool
	projectID string
}

const laneDevRelease replayLane = "dev-release"

// authorizeDevRelease is not mounted. A step has neither the operator's
// AIHub key nor the machine signing key and must not be forwarded here.
func (s *Server) authorizeDevRelease(r *http.Request, policy devReleasePolicy) error {
	unauthorized := func() error { return core.Fail(api.ErrAuthUnauthorized, "", "invalid api key") }
	denied := func() error { return core.Fail(api.ErrAuthForbidden, "", "dev release access denied") }
	unavailable := func() error { return core.Fail(api.ErrCoreInternal, "", "dev release authorization unavailable") }

	if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
		return unauthorized()
	}
	idn, err := s.authenticate(r)
	if err != nil {
		var ae *api.Error
		if errors.As(err, &ae) && ae.Code == api.ErrAuthUnauthorized {
			return unauthorized()
		}
		return unavailable()
	}
	if !policy.enabled || policy.projectID == "" || idn.UserType != "human" || scopeCheck(idn, policy.projectID) != nil {
		return denied()
	}

	// Global administrators are not release members without a membership row.
	role, err := s.memberRole(policy.projectID, idn.UserID)
	if err != nil {
		return unavailable()
	}
	if role == "" {
		return denied()
	}
	var status string
	err = s.DB.QueryRowContext(r.Context(), `SELECT status FROM projects WHERE id=?1`, policy.projectID).Scan(&status)
	if errors.Is(err, sql.ErrNoRows) {
		return denied()
	}
	if err != nil {
		return unavailable()
	}
	if status != api.ProjectStatusActive {
		return denied()
	}

	if _, err := s.verifyMachine(r, idn, laneDevRelease, nil); err != nil {
		var ae *api.Error
		if errors.As(err, &ae) {
			return denied()
		}
		return unavailable()
	}
	return nil
}
