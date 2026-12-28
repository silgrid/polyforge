package server

// A conversation is read by its members; a global admin also reads a direct one it is
// not in, never a group. Only members write, only a group's creator adds or removes
// members or deletes it, and only its sender deletes an image. The strict decoders
// refuse unknown fields, so no work item, machine or broadcast address exists.

import (
	"encoding/json"
	"io"
	"net/http"
	"strconv"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// sendBodyMax bounds the send's body alone: its images' bytes take a third more as
// base64.
const sendBodyMax = 8 << 20

func decodeBodyStrict(r *http.Request, v any) error { return decodeBodyWithin(r, 1<<20, v) }

func decodeBodyWithin(r *http.Request, max int64, v any) error {
	dec := json.NewDecoder(io.LimitReader(r.Body, max))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return core.Fail(api.ErrCoreBadInput, "", "invalid body: %v", err)
	}
	return nil
}

func (s *Server) hSendMessage(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.SendMessage
	if err := decodeBodyWithin(r, sendBodyMax, &req); err != nil {
		return err
	}
	msg, err := s.Messages.Send(idn.UserID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, msg)
}

func (s *Server) hListConversations(w http.ResponseWriter, r *http.Request, idn *identity) error {
	list, err := s.Messages.ListConversations(idn.UserID, idn.Role == "admin")
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.ConversationsAnswer{Conversations: list})
}

func (s *Server) hListMessages(w http.ResponseWriter, r *http.Request, idn *identity) error {
	q := r.URL.Query()
	after, _ := strconv.ParseInt(q.Get("after"), 10, 64)
	before, _ := strconv.ParseInt(q.Get("before"), 10, 64)
	limit, _ := strconv.Atoi(q.Get("limit"))
	page, err := s.Messages.Page(idn.UserID, r.PathValue("id"), idn.Role == "admin", after, before, limit)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, page)
}

func (s *Server) hGetMessage(w http.ResponseWriter, r *http.Request, idn *identity) error {
	msg, err := s.Messages.Get(idn.UserID, r.PathValue("id"), idn.Role == "admin")
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, msg)
}

func (s *Server) hGetMessageImage(w http.ResponseWriter, r *http.Request, idn *identity) error {
	img, data, err := s.Messages.ReadImage(idn.UserID, r.PathValue("id"), r.PathValue("image"), idn.Role == "admin")
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", img.Mime)
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	_, _ = w.Write(data)
	return nil
}

func (s *Server) hDeleteMessageImage(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := s.Messages.DeleteImage(idn.UserID, r.PathValue("id"), r.PathValue("image"), idn.Role == "admin"); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hAckMessage(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.AckMessage
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	if err := s.Messages.Acknowledge(idn.UserID, req); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hCreateGroup(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.CreateGroup
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	conv, err := s.Messages.CreateGroup(idn.UserID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, conv)
}

func (s *Server) hGetConversation(w http.ResponseWriter, r *http.Request, idn *identity) error {
	conv, err := s.Messages.Conversation(idn.UserID, r.PathValue("id"), idn.Role == "admin")
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, conv)
}

func (s *Server) hAddGroupMembers(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.AddMembers
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	conv, err := s.Messages.AddGroupMembers(idn.UserID, r.PathValue("id"), req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, conv)
}

func (s *Server) hRemoveGroupMember(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := s.Messages.RemoveGroupMember(idn.UserID, r.PathValue("id"), r.PathValue("user")); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hLeaveGroup(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := s.Messages.LeaveGroup(idn.UserID, r.PathValue("id")); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hDeleteGroup(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := s.Messages.DeleteGroup(idn.UserID, r.PathValue("id")); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}
