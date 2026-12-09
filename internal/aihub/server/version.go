package server

// version.go: GET /api/v1/version, the AIHub binary's own build version,
// so a host can decide whether this AIHub is new enough for it before it
// relies on routes a newer AIHub adds.

import (
	"net/http"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/version"
)

// hVersion answers the build version to any key holder; an un-stamped
// build answers "dev".
func (s *Server) hVersion(w http.ResponseWriter, _ *http.Request, _ *identity) error {
	return reply(w, http.StatusOK, api.VersionResponse{Version: version.Version})
}
