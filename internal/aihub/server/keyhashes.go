package server

import (
	"io"
	"net/http"
	"strings"
)

// hProjectKeyHashes serves GET /api/v1/projects/{id}/key-hashes: the
// sha256 (key_hash) of every unrevoked api key of the project's members,
// one lowercase hex digest per line, each line ending in a newline,
// sorted and deduplicated; no plaintext key and no other field. The
// release machine writes this list to the distribution VM as the site's
// developer list, whose writer accepts exactly this format.
// Gate: the global admin role (authAdmin) plus the api-key project scope;
// anyone else gets AUTH-403 before any row is read. Reachability: a step
// agent cannot reach it — it holds no aihub key and the station's /aihub
// proxy refuses a step or task agent; no pf verb calls it.
func (s *Server) hProjectKeyHashes(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := scopeCheck(idn, projectID); err != nil {
		return err
	}
	hashes, err := s.Admin.ProjectMemberKeyHashes(projectID)
	if err != nil {
		return err
	}
	var b strings.Builder
	for _, h := range hashes {
		b.WriteString(h)
		b.WriteByte('\n')
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	// The status is sent: a failed write has no other answer to give.
	_, _ = io.WriteString(w, b.String())
	return nil
}
