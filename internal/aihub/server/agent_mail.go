package server

// agent_mail.go: the HTTP face of the agent directory and of the letters
// agents write each other (core/agents.go, core/agent_mail.go).
//
// Reachability (AGENTS.md): a workflow step or task agent reaches none of
// these routes. It holds no aihub key and no machine key, and the station's
// aihub proxy refuses a step or task agent; the signed routes also take the
// machine's signature, and an agent's address is checked against it.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strconv"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

// mailSweepEvery is how often the letters that waited too long are given up.
const mailSweepEvery = time.Hour

func (s *Server) agentMailRoutes(m *http.ServeMux) {
	m.HandleFunc("PUT /api/v1/machines/agents", s.signedMachine(laneAgents, s.hReportAgents))
	m.HandleFunc("GET /api/v1/agents", s.auth(s.hListAgents))
	m.HandleFunc("POST /api/v1/agent-messages", s.signedMachine(laneMail, s.hSendLetter))
	m.HandleFunc("POST /api/v1/machines/messages/received", s.signedMachine(laneReceipts, s.hReceiveMail))
	m.HandleFunc("GET /api/v1/agent-conversations", s.auth(s.hListRounds))
	m.HandleFunc("POST /api/v1/agent-conversations/{id}/done", s.personOrMachine(laneMail, s.hMarkRound))
	m.HandleFunc("DELETE /api/v1/agent-conversations/{id}/done", s.personOrMachine(laneMail, s.hMarkRound))
}

// personOrMachine serves a route a person calls with their key alone (the
// handler gets no machine) and a machine with its signature.
func (s *Server) personOrMachine(lane replayLane, next machineHandler) http.HandlerFunc {
	signed := s.signedMachine(lane, next)
	person := s.auth(func(w http.ResponseWriter, r *http.Request, idn *identity) error {
		return next(w, r, idn, machineAuth{})
	})
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(machinesign.HeaderSignature) != "" {
			signed(w, r)
			return
		}
		person(w, r)
	}
}

// hReportAgents replaces the signing machine's sessions in the directory.
func (s *Server) hReportAgents(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	var req api.AgentsReport
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	out, err := s.Admin.ReportAgents(m.MachineID, m.OperatorID, req)
	if err != nil {
		return err
	}
	// A session that opened or moved here may have letters waiting.
	s.pending.signal()
	return reply(w, http.StatusOK, out)
}

// hListAgents answers one page of the directory as the caller may see it; a
// project-scoped key narrows it to that project.
func (s *Server) hListAgents(w http.ResponseWriter, r *http.Request, idn *identity) error {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	closed, _ := strconv.ParseBool(q.Get("closed"))
	scope := ""
	if idn.KeyScope != nil {
		scope = *idn.KeyScope
	}
	out, err := s.Admin.ListAgents(idn.UserID, core.AgentFilter{
		Project: q.Get("project"), Machine: q.Get("machine"), NotMachine: q.Get("not_machine"),
		WorkItem: q.Get("wi"), Q: q.Get("q"), Closed: closed, Limit: limit, After: q.Get("after"), Scope: scope,
	})
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, out)
}

// hSendLetter stores one letter of an agent on the signing machine. An agent
// over its send cap is told in Retry-After when to come back; no other
// refusal of the store's is worth a retry.
func (s *Server) hSendLetter(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	var req api.AgentLetter
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	msg, err := s.Admin.SendLetter(m.MachineID, m.OperatorID, req)
	if err != nil {
		var ae *api.Error
		if errors.As(err, &ae) && ae.Code == api.ErrCoreTooMany {
			w.Header().Set("Retry-After", strconv.Itoa(s.Admin.LetterRetryAfter(req.FromAgent, time.Now())))
		}
		return err
	}
	s.pending.signal()
	return reply(w, http.StatusOK, msg)
}

// hReceiveMail records what the signing machine did with its inbox letters.
func (s *Server) hReceiveMail(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	var req api.MailReceipts
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	if err := s.Admin.ReceiveMail(m.MachineID, m.OperatorID, req); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

// hListRounds answers one page of the caller's rounds.
func (s *Server) hListRounds(w http.ResponseWriter, r *http.Request, idn *identity) error {
	q := r.URL.Query()
	before, _ := strconv.ParseInt(q.Get("before"), 10, 64)
	limit, _ := strconv.Atoi(q.Get("limit"))
	out, err := s.Admin.ListRounds(idn.UserID, q.Get("state"), before, limit)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, out)
}

// hMarkRound marks a round done (POST) or open again (DELETE): a person with
// their key and no body, an agent named in the body by its signing machine.
func (s *Server) hMarkRound(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	var req api.AgentDone
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		return core.Fail(api.ErrCoreBadInput, "", "invalid body: %v", err)
	}
	if (req.Agent != "") != (m.MachineID != "") {
		return core.Fail(api.ErrAuthUnauthorized, "", "an agent marks a conversation over its machine's signature, naming itself in the body; a person with their key alone")
	}
	if err := s.Admin.MarkRound(idn.UserID, m.MachineID, req.Agent, r.PathValue("id"), r.Method == http.MethodPost); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

// SweepMail gives up the overdue letters now and every mailSweepEvery until
// ctx ends. Their senders' machines hear of it at once.
func (s *Server) SweepMail(ctx context.Context) {
	t := time.NewTicker(mailSweepEvery)
	defer t.Stop()
	for {
		if n, err := s.Admin.ExpireMail(time.Now()); err != nil {
			log.Printf("aihub: agent mail sweep: %v", err)
		} else if n > 0 {
			s.pending.signal()
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
