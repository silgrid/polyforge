package server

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

func (s *Server) hReportAgents(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	var req api.AgentsReport
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	out, err := s.Messages.ReportAgents(m.MachineID, m.OperatorID, req)
	if err != nil {
		return err
	}
	s.pending.signal()
	return reply(w, http.StatusOK, out)
}

func (s *Server) hListAgents(w http.ResponseWriter, r *http.Request, idn *identity) error {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	closed, _ := strconv.ParseBool(q.Get("closed"))
	scope := ""
	if idn.KeyScope != nil {
		scope = *idn.KeyScope
	}
	out, err := s.Messages.ListAgents(idn.UserID, core.AgentFilter{
		Project: q.Get("project"), Machine: q.Get("machine"), NotMachine: q.Get("not_machine"),
		WorkItem: q.Get("wi"), Q: q.Get("q"), Closed: closed, Limit: limit, After: q.Get("after"), Scope: scope,
		PublicButlers: s.live.publicButlers(s.machinesStaleAfter()),
	})
	if err != nil {
		return err
	}
	hosts, err := s.hostsHeard()
	if err != nil {
		return err
	}
	for i := range out.Agents {
		if a := &out.Agents[i]; a.Public || a.UserID == idn.UserID {
			a.State, a.StateSince = hosts.agent(a.MachineID, a.Address)
		}
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hSendLetter(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	var req api.AgentLetter
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	msg, err := s.Messages.SendLetter(m.MachineID, m.OperatorID, req)
	if err != nil {
		var ae *api.Error
		if errors.As(err, &ae) && ae.Code == api.ErrCoreTooMany {
			w.Header().Set("Retry-After", strconv.Itoa(s.Messages.LetterRetryAfter(req.FromAgent, time.Now())))
		}
		return err
	}
	s.pending.signal()
	return reply(w, http.StatusOK, msg)
}

func (s *Server) hReceiveMail(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	var req api.MailReceipts
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	if err := s.Messages.ReceiveMail(m.MachineID, m.OperatorID, req); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hListRounds(w http.ResponseWriter, r *http.Request, idn *identity) error {
	q := r.URL.Query()
	before, _ := strconv.ParseInt(q.Get("before"), 10, 64)
	limit, _ := strconv.Atoi(q.Get("limit"))
	out, err := s.Messages.ListRounds(idn.UserID, q.Get("state"), before, limit, s.live.publicButlers(s.machinesStaleAfter()))
	if err != nil {
		return err
	}
	hosts, err := s.hostsHeard()
	if err != nil {
		return err
	}
	for i := range out.Conversations {
		out.Conversations[i].Progress = hosts.progress(&out.Conversations[i], idn.UserID)
	}
	return reply(w, http.StatusOK, out)
}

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
	if err := s.Messages.MarkRound(idn.UserID, m.MachineID, req.Agent, r.PathValue("id"), r.Method == http.MethodPost); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) SweepMail(ctx context.Context) {
	t := time.NewTicker(mailSweepEvery)
	defer t.Stop()
	for {
		if n, err := s.Messages.ExpireMail(time.Now()); err != nil {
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
