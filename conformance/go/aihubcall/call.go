// Package aihubcall drives the frozen Go AIHub client (the conformance
// oracle, conformance/go/oracle/aihubclient) by name, so a TS port can be
// held to it call for call (polyforge#286 dev.29 B3, plan-test S1): a call is
// a method name and its arguments as JSON, a result is the method's answer
// in a language-neutral shape.
//
//   - vectors_test.go records, for a fixed list of calls against a capture
//     server with canned answers, every request the client put on the wire
//     (method, request URI, headers, body bytes, machine signature) and the
//     result it made of the answer:
//     conformance/tables/aihubclient-vectors.json, written by
//     `PF_WRITE_B3_VECTORS=1 go test ./conformance/go/aihubcall`; packages/
//     packages/hub/test/aihub-client.test.ts replays it through the TS client.
//   - runner/ is a command that runs a call list against a live AIHub; the
//     pf-core live test runs the same list through the TS client against a
//     second AIHub started the same way and compares the two.
//
// A result is {"ok": <answer>} or {"err": <error>}. An answer is
// {"b64": base64} for a raw body (json.RawMessage, []byte; {"nil": true} for
// a nil one), {"json": text} for a typed value (its json.Marshal), null for a
// method that answers only an error, and {"status", "content_type", "b64"}
// for Forward. An error is {"api": api.Error} for a typed refusal (the
// server's envelope or the client's status-synthesized code) and
// {"kind": "other"} for anything else (transport, decode): the TS and Go
// texts of those differ by construction and are not compared.
package aihubcall

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

// Call is one client method call.
type Call struct {
	Name string            `json:"call"`
	Args []json.RawMessage `json:"args,omitempty"`
}

// Err is a call's error, as compared across implementations.
type Err struct {
	API  *api.Error `json:"api,omitempty"`
	Kind string     `json:"kind,omitempty"`
}

// Result is a call's answer or error.
type Result struct {
	OK  json.RawMessage `json:"ok,omitempty"`
	Err *Err            `json:"err,omitempty"`
}

type args []json.RawMessage

func (a args) into(i int, v any) {
	if i >= len(a) {
		panic(fmt.Sprintf("aihubcall: argument %d missing", i))
	}
	if err := json.Unmarshal(a[i], v); err != nil {
		panic(fmt.Sprintf("aihubcall: argument %d: %v", i, err))
	}
}

func (a args) str(i int) string {
	var s string
	a.into(i, &s)
	return s
}

func (a args) int(i int) int {
	var n int
	a.into(i, &n)
	return n
}

func (a args) int64(i int) int64 {
	var n int64
	a.into(i, &n)
	return n
}

func (a args) bool(i int) bool {
	var b bool
	a.into(i, &b)
	return b
}

func (a args) strs(i int) []string {
	var s []string
	a.into(i, &s)
	return s
}

// body is a generic body argument: JSON null is no body (nil), anything else
// the JSON value itself (json.Marshal compacts a RawMessage).
func (a args) body(i int) any {
	if i >= len(a) || string(a[i]) == "null" {
		return nil
	}
	return a[i]
}

func fail(err error) Result {
	var ae *api.Error
	if errors.As(err, &ae) {
		return Result{Err: &Err{API: ae}}
	}
	return Result{Err: &Err{Kind: "other"}}
}

func okJSON(v any) Result {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	s, _ := json.Marshal(map[string]string{"json": string(b)})
	return Result{OK: s}
}

func okBytes(b []byte) Result {
	if b == nil {
		return Result{OK: json.RawMessage(`{"nil":true}`)}
	}
	s, _ := json.Marshal(map[string]string{"b64": base64.StdEncoding.EncodeToString(b)})
	return Result{OK: s}
}

func raw(b json.RawMessage, err error) Result {
	if err != nil {
		return fail(err)
	}
	return okBytes(b)
}

func typed[T any](v T, err error) Result {
	if err != nil {
		return fail(err)
	}
	return okJSON(v)
}

func only(err error) Result {
	if err != nil {
		return fail(err)
	}
	return Result{OK: json.RawMessage("null")}
}

// Invoke runs one call on c. A call that names no client method, or whose
// arguments do not decode, panics: the call list is the test's own.
func Invoke(c *aihubclient.Client, call Call) Result {
	a := args(call.Args)
	ctx := context.Background()
	switch call.Name {
	case "SetAPIKey":
		c.SetAPIKey(a.str(0))
		return only(nil)
	case "Do":
		var out json.RawMessage
		err := c.Do(a.str(0), a.str(1), a.body(2), &out)
		return raw(out, err)
	case "DoContext":
		var out json.RawMessage
		err := c.DoContext(ctx, a.str(0), a.str(1), a.body(2), &out)
		return raw(out, err)
	case "DoNoOut":
		return only(c.Do(a.str(0), a.str(1), a.body(2), nil))
	case "SignedDo":
		var out json.RawMessage
		err := c.SignedDo(a.str(0), a.str(1), a.body(2), &out)
		return raw(out, err)
	case "Forward":
		var body []byte
		a.into(2, &body)
		st, ct, b, err := c.Forward(ctx, a.str(0), a.str(1), body, a.str(3))
		if err != nil {
			return fail(err)
		}
		s, _ := json.Marshal(struct {
			Status      int    `json:"status"`
			ContentType string `json:"content_type"`
			B64         string `json:"b64"`
		}{st, ct, base64.StdEncoding.EncodeToString(b)})
		return Result{OK: s}
	case "GetWorkItem":
		return typed(c.GetWorkItem(a.str(0)))
	case "GetWorkItemEvents":
		return typed(c.GetWorkItemEvents(a.str(0)))
	case "Queue":
		return typed(c.Queue(a.str(0)))
	case "CreateWorkItem":
		var req aihubclient.CreateWorkItemRequest
		a.into(0, &req)
		return raw(c.CreateWorkItem(req))
	case "GetWorkItemRaw":
		return raw(c.GetWorkItemRaw(a.str(0)))
	case "PatchWorkItem":
		var body map[string]any
		a.into(1, &body)
		return raw(c.PatchWorkItem(a.str(0), body))
	case "AddComment":
		var req api.AddCommentRequest
		a.into(1, &req)
		return raw(c.AddComment(a.str(0), req))
	case "CancelWorkItem":
		return raw(c.CancelWorkItem(a.str(0)))
	case "WrapWorkItem":
		var req api.WrapRequest
		a.into(1, &req)
		return raw(c.WrapWorkItem(a.str(0), req))
	case "ListWorkItemsRaw":
		return raw(c.ListWorkItemsRaw(a.str(0), a.str(1), a.int(2)))
	case "ListChildren":
		return typed(c.ListChildren(a.str(0)))
	case "ListWorkItems":
		var f aihubclient.WorkItemFilter
		a.into(0, &f)
		return typed(c.ListWorkItems(f))
	case "ListWorkItemsFilteredRaw":
		var f aihubclient.WorkItemFilter
		a.into(0, &f)
		return raw(c.ListWorkItemsFilteredRaw(f))
	case "ListWorkItemSummariesRaw":
		var f aihubclient.WorkItemFilter
		a.into(0, &f)
		return raw(c.ListWorkItemSummariesRaw(f))
	case "WriteAttrs":
		var req api.AttrsWriteRequest
		a.into(1, &req)
		return typed(c.WriteAttrs(a.str(0), req))
	case "ReadyQueueRaw":
		return raw(c.ReadyQueueRaw(a.str(0)))
	case "AddDependency":
		return raw(c.AddDependency(a.str(0), a.str(1), a.str(2)))
	case "RemoveDependency":
		return raw(c.RemoveDependency(a.str(0), a.str(1), a.str(2)))
	case "DependenciesRaw":
		return raw(c.DependenciesRaw(a.str(0)))
	case "SearchMemories":
		return raw(c.SearchMemories(a.str(0), a.str(1), a.str(2), a.strs(3), a.int(4), a.str(5), a.str(6), a.str(7), a.str(8)))
	case "GetMemory":
		return raw(c.GetMemory(a.str(0)))
	case "GetMemoryContent":
		b, err := c.GetMemoryContent(a.str(0))
		if err != nil {
			return fail(err)
		}
		return okBytes(b)
	case "CreateUser":
		var req aihubclient.UserCreateRequest
		a.into(0, &req)
		return raw(c.CreateUser(req))
	case "ListUsers":
		return raw(c.ListUsers())
	case "GetUser":
		return raw(c.GetUser(a.str(0)))
	case "PatchUser":
		var req aihubclient.UserPatchRequest
		a.into(1, &req)
		return raw(c.PatchUser(a.str(0), req))
	case "SearchUsers":
		return raw(c.SearchUsers(a.str(0)))
	case "Me":
		return raw(c.Me())
	case "CreateApiKey":
		var req aihubclient.ApiKeyCreateRequest
		a.into(0, &req)
		return raw(c.CreateApiKey(req))
	case "ListApiKeys":
		return raw(c.ListApiKeys())
	case "RevokeApiKey":
		return raw(c.RevokeApiKey(a.str(0)))
	case "CreateProject":
		var req aihubclient.ProjectCreateRequest
		a.into(0, &req)
		return raw(c.CreateProject(req))
	case "ListProjects":
		return raw(c.ListProjects(a.bool(0)))
	case "GetProject":
		return raw(c.GetProject(a.str(0)))
	case "PatchProject":
		var req aihubclient.ProjectPatchRequest
		a.into(1, &req)
		return raw(c.PatchProject(a.str(0), req))
	case "DeleteProject":
		return raw(c.DeleteProject(a.str(0), a.bool(1)))
	case "DeactivateProject":
		return raw(c.DeactivateProject(a.str(0)))
	case "RestoreProject":
		return raw(c.RestoreProject(a.str(0)))
	case "Backup":
		return raw(c.Backup())
	case "Heartbeat":
		var req aihubclient.MachineHeartbeat
		a.into(0, &req)
		return typed(c.Heartbeat(req))
	case "ListMachinesRaw":
		return raw(c.ListMachinesRaw())
	case "SessionClaim":
		var req api.SessionClaimRequest
		a.into(0, &req)
		return typed(c.SessionClaim(req))
	case "SessionAttach":
		var req api.SessionAttachRequest
		a.into(1, &req)
		return typed(c.SessionAttach(a.str(0), req))
	case "ForceEndSession":
		return only(c.ForceEndSession(a.str(0), a.str(1)))
	case "SessionVerify":
		return typed(c.SessionVerify(a.str(0), a.str(1)))
	case "SessionEnd":
		var req api.SessionEndRequest
		a.into(1, &req)
		return only(c.SessionEnd(a.str(0), req))
	case "ResumeParkedWorkItem":
		var req api.ResumeParkedRequest
		a.into(1, &req)
		return raw(c.ResumeParkedWorkItem(a.str(0), req))
	case "TransitionWorkItem":
		var req api.TransitionRequest
		a.into(1, &req)
		return raw(c.TransitionWorkItem(a.str(0), req))
	case "Inbox":
		return typed(c.Inbox(a.str(0), time.Duration(a.int64(1))*time.Millisecond))
	case "AnswerQuery":
		var body api.QueryAnswerBody
		a.into(1, &body)
		return only(c.AnswerQuery(a.str(0), body))
	case "ProgressQuery":
		return typed(c.ProgressQuery(a.str(0), a.str(1)))
	case "RekeyMachine":
		return raw(c.RekeyMachine(a.str(0), a.str(1)))
	case "SendMessage":
		var req api.SendMessage
		a.into(0, &req)
		return raw(c.SendMessage(req))
	case "ListConversations":
		return raw(c.ListConversations())
	case "GetConversation":
		return raw(c.GetConversation(a.str(0)))
	case "CreateGroup":
		var req api.CreateGroup
		a.into(0, &req)
		return raw(c.CreateGroup(req))
	case "AddGroupMembers":
		return raw(c.AddGroupMembers(a.str(0), a.strs(1)))
	case "LeaveGroup":
		return raw(c.LeaveGroup(a.str(0)))
	case "DeleteGroup":
		return raw(c.DeleteGroup(a.str(0)))
	case "ProjectContacts":
		return typed(c.ProjectContacts(a.str(0)))
	case "ProjectContactsWithCaller":
		return typed(c.ProjectContactsWithCaller(ctx, a.str(0)))
	case "ListMessages":
		return raw(c.ListMessages(a.str(0), a.int64(1), a.int64(2), a.int(3)))
	case "GetMessage":
		return raw(c.GetMessage(a.str(0)))
	case "Acknowledge":
		return raw(c.Acknowledge(a.str(0), a.int64(1)))
	case "DeliverMessage":
		return only(c.DeliverMessage(a.str(0), a.int64(1)))
	case "AcquireLease":
		var req api.LeaseAcquire
		a.into(1, &req)
		return typed(c.AcquireLease(a.str(0), req))
	case "RenewLease":
		var req api.LeaseRenew
		a.into(1, &req)
		return typed(c.RenewLease(a.str(0), req))
	case "ReleaseLease":
		var req api.LeaseRelease
		a.into(1, &req)
		return typed(c.ReleaseLease(a.str(0), req))
	case "LookupLease":
		return typed(c.LookupLease(a.str(0), a.str(1)))
	}
	panic("aihubcall: unknown call " + call.Name)
}
