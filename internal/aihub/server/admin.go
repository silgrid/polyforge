package server

import (
	"database/sql"
	"errors"
	"log"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func (s *Server) hCreateUser(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.UserCreateRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	u, err := s.Admin.CreateUser(req.DisplayName, req.Email, req.Role, req.UserType)
	if err != nil {
		return err
	}
	return reply(w, http.StatusCreated, u)
}

func (s *Server) hListUsers(w http.ResponseWriter, r *http.Request, idn *identity) error {
	users, total, err := s.Admin.ListUsers()
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.ListResponse[api.User]{Items: users, Total: total})
}

func (s *Server) hCreateAPIKey(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.APIKeyCreateRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	scope := ""
	if req.ProjectID != nil {
		scope = *req.ProjectID
	}
	key, err := s.Admin.CreateAPIKey(req.UserID, req.Name, scope)
	if err != nil {
		return err
	}
	return reply(w, http.StatusCreated, key)
}

func (s *Server) hRevokeAPIKey(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := s.Admin.RevokeAPIKey(r.PathValue("id")); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]string{"status": "revoked"})
}

func (s *Server) hCreateProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if idn.Role != "admin" {
		if idn.UserType != "human" {
			return core.Fail(api.ErrAuthForbidden, "", "project creation requires a human user or an admin (a machine user cannot create projects)")
		}
		if idn.KeyScope != nil {
			return core.Fail(api.ErrAuthForbidden, "", "project creation requires an unscoped api key (this key is scoped to one project)")
		}
	}
	var req core.CreateProjectRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	p, err := s.Admin.CreateProject(req, idn.UserID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusCreated, p)
}

func (s *Server) hMe(w http.ResponseWriter, r *http.Request, idn *identity) error {
	me, err := s.Admin.Me(idn.UserID)
	if err != nil {
		return err
	}
	if idn.KeyScope != nil {
		me.ProjectScope = *idn.KeyScope
	}
	return reply(w, http.StatusOK, me)
}

func (s *Server) hSearchUsers(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if idn.Role != "admin" {
		denied := core.Fail(api.ErrAuthForbidden, "", "user search requires admin or a human maintainer of an active project")
		if idn.UserType != "human" {
			return denied
		}
		scope := ""
		if idn.KeyScope != nil {
			scope = *idn.KeyScope
		}
		var one int
		err := s.DB.QueryRow(`SELECT 1 FROM project_members m JOIN projects p ON p.id = m.project_id
			WHERE m.user_id=?1 AND m.role='maintainer' AND p.status='active' AND (?2='' OR m.project_id=?2)
			LIMIT 1`,
			idn.UserID, scope).Scan(&one)
		if errors.Is(err, sql.ErrNoRows) {
			return denied
		}
		if err != nil {
			return err
		}
	}
	users, total, err := s.Admin.SearchUsers(r.URL.Query().Get("q"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.ListResponse[api.UserSummary]{Items: users, Total: total})
}

func (s *Server) hListProjects(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if r.URL.Query().Get("deleted") == "1" {
		if idn.Role != "admin" || idn.KeyScope != nil {
			return core.Fail(api.ErrAuthForbidden, "", "listing deleted projects requires an unscoped admin")
		}
		projects, total, err := s.Admin.ListDeletedProjects(nil)
		if err != nil {
			return err
		}
		return reply(w, http.StatusOK, api.ListResponse[api.Project]{Items: projects, Total: total})
	}
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
	projects, total, err := s.Admin.ListProjects(r.URL.Query().Get("include_deactivated") == "1", readable)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.ListResponse[api.Project]{Items: projects, Total: total})
}

func (s *Server) hGetProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.mustRead(idn, projectID, "project %q", r.PathValue("id")); err != nil {
		return err
	}
	p, err := s.Admin.GetProject(r.PathValue("id"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, p)
}

func (s *Server) hGetUser(w http.ResponseWriter, r *http.Request, idn *identity) error {
	u, err := s.Admin.GetUser(r.PathValue("id"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, u)
}

func (s *Server) hPatchUser(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.UserPatchRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	u, err := s.Admin.PatchUser(r.PathValue("id"), req.DisplayName, req.Role)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, u)
}

func (s *Server) hListAPIKeys(w http.ResponseWriter, r *http.Request, idn *identity) error {
	keys, total, err := s.Admin.ListAPIKeys()
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.ListResponse[core.APIKeyInfo]{Items: keys, Total: total})
}

func (s *Server) hPatchProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := scopeCheck(idn, projectID); err != nil {
		return err
	}
	if idn.Role != "admin" {
		role, merr := s.memberRole(projectID, idn.UserID)
		if merr != nil || role != "maintainer" {
			return core.Fail(api.ErrAuthForbidden, "", "project patch requires admin or project maintainer")
		}
	}
	var req core.ProjectPatchRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	p, err := s.Admin.PatchProject(r.PathValue("id"), req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, p)
}

func (s *Server) hPutProjectSettings(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.requireProjectMaintainer(idn, projectID, "project settings"); err != nil {
		return err
	}
	var req core.ProjectSettingsRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	p, err := s.Admin.PutProjectSettings(r.PathValue("id"), req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, p)
}

func (s *Server) hDeactivateProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.requireProjectMaintainer(idn, projectID, "project deactivation"); err != nil {
		return err
	}
	p, err := s.Admin.DeactivateProject(r.PathValue("id"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, p)
}

func (s *Server) hRestoreProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOfAny(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.requireProjectMaintainer(idn, projectID, "project restore"); err != nil {
		return err
	}
	var p *api.Project
	if idn.Role == "admin" && idn.KeyScope == nil {
		p, err = s.Admin.RestoreProjectAsAdmin(projectID)
	} else {
		p, err = s.Admin.RestoreProject(projectID)
	}
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, p)
}

func (s *Server) hBackup(w http.ResponseWriter, r *http.Request, idn *identity) error {
	name, err := s.Admin.Backup(s.DataDir)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]string{"backup": name})
}

func (s *Server) hDeleteProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := scopeCheck(idn, projectID); err != nil {
		return err
	}
	dryRun := r.URL.Query().Get("dry_run") == "1"
	if !dryRun {
		s.repoMu.Lock()
	}
	res, err := s.Admin.DeleteProject(projectID, dryRun)
	if !dryRun {
		s.repoMu.Unlock()
	}
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, res)
}

const closedRepoKeep = 14 * 24 * time.Hour

func (s *Server) RemoveClosedRepos() {
	ids, err := s.Admin.WorkItemIDsClosedBefore(time.Now().Add(-closedRepoKeep))
	if err != nil {
		log.Printf("server: closed tickets' repos: %v", err)
		return
	}
	ids = slices.DeleteFunc(ids, func(id string) bool {
		_, err := os.Stat(s.Git.RepoDir(id))
		return os.IsNotExist(err)
	})
	removed := 0
	var failed []string
	for _, id := range ids {
		if s.beforeRemoveClosedRepo != nil {
			s.beforeRemoveClosedRepo(id)
		}
		s.repoMu.Lock()
		deleted, derr := s.Admin.WorkItemProjectDeleted(id)
		var rerr error
		if derr == nil && !deleted {
			rerr = os.RemoveAll(s.Git.RepoDir(id))
		}
		s.repoMu.Unlock()
		if derr != nil {
			log.Printf("server: closed tickets' repos: check %s: %v", id, derr)
			continue
		}
		if deleted {
			continue
		}
		if rerr != nil {
			failed = append(failed, s.Git.RepoDir(id))
		} else {
			removed++
		}
	}
	if removed > 0 {
		log.Printf("server: closed tickets' repos: removed %d", removed)
	}
	if len(failed) > 0 {
		log.Printf("server: closed tickets' repos: removing %s failed (the next pass retries)", strings.Join(failed, ", "))
	}
}
