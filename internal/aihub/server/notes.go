package server

// notes.go: the run-note doors (core/notes.go).
//
// Reachability (AGENTS.md): the two writes — add and mark — are signed
// machine routes the work item's session holder calls; a step agent holds
// no AIHub key and no machine key and reaches them only through its
// station, which takes the work item from the step's own token. The reads
// are Bearer routes a step agent cannot reach either: the CLI refuses `pf file` inside a step and the station's
// `/aihub` proxy refuses a step or task token.

import (
	"net/http"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// noteWriteGrant authorizes a signed note write: the machine's operator
// writes the work item's project, which is live (the session holder is
// checked in the write's own transaction).
func (s *Server) noteWriteGrant(idn *identity, ref string) (*wiGrant, error) {
	g, err := s.resolveWIGrant(idn, ref)
	if err != nil {
		return nil, err
	}
	if err := g.requireWrite(); err != nil {
		return nil, err
	}
	return g, s.refuseDeactivated(g.projectID)
}

// hAddNote: 201 with a new note, 200 with the note its dedup already
// stored.
func (s *Server) hAddNote(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	g, err := s.noteWriteGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	var req api.RunNoteAdd
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	n, created, err := s.WIs.AddNote(g.id, m.MachineID, req)
	if err != nil {
		return err
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	return reply(w, status, n)
}

func (s *Server) hMarkNote(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	g, err := s.noteWriteGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	var req api.RunNoteMark
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	n, err := s.WIs.MarkNote(g.id, r.PathValue("nid"), m.MachineID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, n)
}

func (s *Server) hWorkItemNotes(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireRead(); err != nil {
		return err
	}
	list, err := s.WIs.WorkItemNotes(g.id)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, list)
}

// hGetNote reads one note for whoever reads its work item; anyone else
// gets the missing-note answer.
func (s *Server) hGetNote(w http.ResponseWriter, r *http.Request, idn *identity) error {
	nid := r.PathValue("nid")
	wi, err := s.WIs.NoteWorkItem(nid)
	if err != nil {
		return err
	}
	g, err := s.resolveWIGrant(idn, wi)
	if err != nil {
		return err
	}
	if err := g.requireRead(); err != nil {
		return core.Fail(api.ErrCoreNotFound, "", "run note %s", nid)
	}
	n, err := s.WIs.Note(nid)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, n)
}

// hListNotes narrows to the caller's readable projects before anything
// else; an unreadable project answers an empty list, like a missing one.
func (s *Server) hListNotes(w http.ResponseWriter, r *http.Request, idn *identity) error {
	q := r.URL.Query()
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
	f := core.NoteFilter{ReadableProjects: readable, Milestone: q.Get("milestone"), State: q.Get("state"), After: q.Get("after")}
	if p := q.Get("project"); p != "" {
		if f.Project, err = s.projectIDOf(p); err != nil {
			return err
		}
	}
	list, err := s.WIs.ListNotes(f)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, list)
}
