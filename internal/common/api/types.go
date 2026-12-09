// Package api defines the shared business contract between the aihub server
// and the pf client: work items, projects, users, sessions, memories and
// the typed error-code registry (session model and routes:
// docs/design/polyforge-vnext/reference.md §2–§5).
//
// v1 deltas vs v0 (removed from the tree; in git history):
//   - SYNC-* and revision-chain endpoints are deleted (git IS the chain).
//   - New GIT-* error codes for the git-http-backend proxy surface.
//   - DAEMON-* codes retained; publish_request is deleted.
package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
)

// WorkItem is the server-side work item record (reference.md §2). Field semantics are
// inherited from the v0 contract; JSON tags are wire-stable.
type WorkItem struct {
	ID          string         `json:"id"`
	Slug        string         `json:"slug"`
	Seq         int64          `json:"seq"`
	ProjectID   string         `json:"project_id"`
	ProjectName string         `json:"project"`
	Goal        string         `json:"goal"`
	Content     *string        `json:"content"`
	ParentID    *string        `json:"parent_id"`
	Status      string         `json:"status"`
	Priority    string         `json:"priority"`
	Milestone   *string        `json:"milestone"`
	Labels      []string       `json:"labels"`
	Attrs       map[string]any `json:"attrs"`
	Reporter    string         `json:"reporter"`
	Assignee    *string        `json:"assignee"`
	WaitingOn   *string        `json:"waiting_on"`
	BundleName  *string        `json:"bundle_name"`
	// Source is who filed it: human, ai or butler (schedule:<name> on rows
	// filed before the butler), stamped by the station at create and never
	// changed.
	Source    string  `json:"source"`
	CreatedAt string  `json:"created_at"`
	UpdatedAt string  `json:"updated_at"`
	ClosedAt  *string `json:"closed_at"`
	// LeaseProjection is the read-only landing-lock projection (polyforge#245
	// epic 3/3): this ticket's own queue state only. Omitted when a reader
	// or a hub that predates it has no evidence; never a hub main status.
	LeaseProjection *LeaseProjection `json:"landing_lock,omitempty"`
	// LanePin is the work item's pinned lane (polyforge#286 dev.31, the
	// workflow registry, workflows.go): omitted when none was written, and
	// by an AIHub or a store that predates it.
	LanePin *LanePin `json:"lane_pin,omitempty"`
}

// WorkItemSummary is one row of the work-item summary list (GET
// /api/v1/work-items/summary, polyforge#286): the fields a work-item list
// shows, without the bodies — no content, attrs, labels, comments or
// repo inventory, which made polyforge's 292-item list 5.3 MB. The JSON
// tags are WorkItem's own, so a reader of the full list reads a summary
// row the same way. ContentFacts stands in for the omitted content: what
// it carries for `pf queue`'s needs-interaction marks.
type WorkItemSummary struct {
	ID          string  `json:"id"`
	Slug        string  `json:"slug"`
	Seq         int64   `json:"seq"`
	ProjectName string  `json:"project"`
	Goal        string  `json:"goal"`
	Status      string  `json:"status"`
	Priority    string  `json:"priority"`
	ParentID    *string `json:"parent_id"`
	// Reporter and Assignee (polyforge#286 dev.31) say whose work item it
	// is — what ?mine= narrows by.
	Reporter   string  `json:"reporter"`
	Assignee   *string `json:"assignee"`
	BundleName *string `json:"bundle_name"`
	Source     string  `json:"source"`
	CreatedAt  string  `json:"created_at"`
	UpdatedAt  string  `json:"updated_at"`
	ClosedAt   *string `json:"closed_at"`
	// SessionFingerprint is the public handle of the work item's current
	// session (omitted without one) — never the secret or its hash;
	// SessionMachine and SessionStartedAt (dev.31) are where and since when
	// that session runs.
	SessionFingerprint string           `json:"session_fingerprint,omitempty"`
	SessionMachine     string           `json:"session_machine,omitempty"`
	SessionStartedAt   string           `json:"session_started_at,omitempty"`
	LeaseProjection    *LeaseProjection `json:"landing_lock,omitempty"`
	// WaitingFor is the full list's derived waiting_for: the unfinished
	// blockers of a ready work item (omitted when it waits on nobody).
	WaitingFor   []WaitingBlocker `json:"waiting_for,omitempty"`
	ContentFacts ContentFacts     `json:"content_facts"`
	// ChildCount is how many work items name this one their parent, of
	// any status (a detached child no longer counts). A work item with
	// children is an epic (v2-converge §12, ruling 1: no kind column), so
	// a list can show the type without reading every row's children.
	ChildCount int `json:"child_count"`
}

// WaitingBlocker is one waiting_for entry: a blocker's slug and status;
// Via is "child" for a child of a bundle-bound parent and omitted for a
// `blocks` dependency edge.
type WaitingBlocker struct {
	Slug   string `json:"slug"`
	Status string `json:"status"`
	Via    string `json:"via,omitempty"`
}

// ContentFacts says what a work item's content carries for the checks
// `pf submit`, the auto-pull wave and `pf queue` share
// (workflow.ContentFactsOf): an acceptance criterion, an analysis section
// with text, and that section's unconfirmed auto-analysis marker.
type ContentFacts struct {
	Acceptance          bool `json:"acceptance"`
	Analysis            bool `json:"analysis"`
	AnalysisUnconfirmed bool `json:"analysis_unconfirmed"`
}

// DisplayName answers the human-facing name of a work item: its slug
// ("<project>#<seq>"), or the id when no slug is known. Machine-side
// references (API paths, capsule.json, state.json keys) keep the id.
func DisplayName(slug, id string) string {
	if slug != "" {
		return slug
	}
	return id
}

// PathName answers the path- and ref-safe readable name of a work item,
// "<project>-<seq>": the slug with its "#" (a zsh EXTENDED_GLOB
// metacharacter and the URL fragment separator) replaced by "-". It names
// the capsule directory and the delivery branch
// polyforge/<project>-<seq>. Project names never
// contain "#", so the seq is always the part after the last "-". The id
// is the answer when no slug is known, or when the slug is not of the
// "<project>#<seq>" shape (it never becomes a path or ref component
// unchecked).
func PathName(slug, id string) string {
	if slugShape.MatchString(slug) {
		return strings.Replace(slug, "#", "-", 1)
	}
	return id
}

// slugShape is the slug a path or ref may be built from: an aihub project
// name (core/admin.go's charset) and a decimal seq.
var slugShape = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,39}#[0-9]+$`)

// WI main statuses (reference.md §2.1). The legal transitions between them
// are conformance/tables/wi-status.json; core/wistatus.go judges them.
const (
	StatusDraft      = "draft"
	StatusNeedsOwner = "needs_owner"
	StatusReady      = "ready"
	StatusRunning    = "running"
	StatusPaused     = "paused"
	StatusParked     = "parked"
	StatusWrapping   = "wrapping"
	StatusDone       = "done"
	StatusCanceled   = "canceled"
	StatusFailed     = "failed"
)

// Statuses lists every main status in display order: preparation, run,
// wrap-up, then the terminal ones.
var Statuses = []string{StatusDraft, StatusNeedsOwner, StatusReady, StatusRunning, StatusPaused,
	StatusParked, StatusWrapping, StatusDone, StatusCanceled, StatusFailed}

// ValidStatus answers whether s is a main status.
func ValidStatus(s string) bool {
	for _, v := range Statuses {
		if v == s {
			return true
		}
	}
	return false
}

// Work-item sources (the source column): who filed it. Rows filed by a
// schedule before the butler replaced schedules keep SourceSchedulePrefix +
// its name; nothing files one any more.
const (
	SourceHuman          = "human"
	SourceAI             = "ai"
	SourceButler         = "butler"
	SourceSchedulePrefix = "schedule:"
)

// ValidSource answers whether a create may file with source s: human, ai
// or butler.
func ValidSource(s string) bool {
	return s == SourceHuman || s == SourceAI || s == SourceButler
}

// KnownSource answers whether s names a source a stored row can carry:
// a ValidSource, or schedule: followed by a schedule name (the lane name
// rule) on an older row.
func KnownSource(s string) bool {
	if ValidSource(s) {
		return true
	}
	name, ok := strings.CutPrefix(s, SourceSchedulePrefix)
	return ok && WorkflowNameRe.MatchString(name)
}

// Dependency kinds. Only KindBlocks holds a work item back.
const (
	KindBlocks     = "blocks"
	KindSupersedes = "supersedes"
	KindRelated    = "related"
	KindFixes      = "fixes"
	KindFollowsUp  = "follows_up"
)

// ClaimForKey is the reserved attrs key naming whose host should claim a
// work item and why: {"user":"<usr_id>","reason":"fixes:<culprit>"}.
// Only a step whose lane lists it in that step's hub.attrs writes it
// (through the station), and the hub clears it when the work item is
// claimed.
const ClaimForKey = "claim_for"

// CurrentStepKey is the reserved attrs key carrying a held work item's
// current step {"step","since","machine","last"?}: written only by the
// daemon holding its session, cleared by the hub when the session ends.
// last {"step","outcome","ended_at"} is how the step before it ended.
const CurrentStepKey = "current_step"

// StepOutcomes are the values of current_step.last.outcome; the TS side
// (pf-core contract wistatus.ts StepOutcomes) lists the same.
var StepOutcomes = []string{"done", "fixup", "fail", "rewind"}

// Priorities.
const (
	PriorityUrgent = "urgent"
	PriorityHigh   = "high"
	PriorityNormal = "normal"
	PriorityLow    = "low"
)

// StepParamsKey is the reserved top-level WI attrs key carrying a QUEUED
// work item's per-ticket step params (polyforge#79): one entry object
// per param, {"<step-id>": {"<param>": {"value": …, "at": <write time>}}}.
// Any machine and any Cell that
// claims the ticket sees them; the daemon's machine-signed attrs route is
// the one writer (a create cannot plant it), and the claim merges them
// into the capsule and clears the key once that publish succeeded.
const StepParamsKey = "step_params"

// Project statuses (polyforge#30): the project's global state. A
// deactivated project is read-only on the server and hidden from the
// default lists; restore brings it back. Only the hard delete removes
// data.
const (
	ProjectStatusActive      = "active"
	ProjectStatusDeactivated = "deactivated"
)

// Project (reference.md §4.1).
type Project struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	// Status is the project's global state: "active" (the only state a
	// pre-v0.2.1 database ever had) or "deactivated" (polyforge#30: the
	// whole project is read-only on the server and hidden from the default
	// lists; restore brings it back — the hard delete stays the only way
	// to lose data).
	Status    string          `json:"status"`
	Repos     []ProjectRepo   `json:"repos"`
	Members   []ProjectMember `json:"members"`
	CreatedAt string          `json:"created_at"`
	UpdatedAt string          `json:"updated_at"`
	// MaxRunning caps the project's running and wrapping work items: a
	// claim past it is refused CLAIM_HELD. Always at least 1 on a store
	// that has the column.
	MaxRunning int `json:"max_running,omitempty"`
}

type ProjectRepo struct {
	Name        string `json:"name"`
	URL         string `json:"url"`
	Description string `json:"description,omitempty"`
}

// ProjectMember is one membership row. Every project answer carries the
// member's display name and user type, joined from its user row
// (polyforge#286); a PATCH `members` entry names user_id and role only,
// and the server ignores the two answer fields there.
type ProjectMember struct {
	UserID      string `json:"user_id"`
	Role        string `json:"role"` // maintainer|writer|viewer
	DisplayName string `json:"display_name,omitempty"`
	UserType    string `json:"user_type,omitempty"` // human|machine
}

// Me is the GET /api/v1/me answer (polyforge#286): the calling key's
// user — id, display name, user type, global role — and the key's
// project scope (the one project id it is limited to; absent for an
// unscoped key).
type Me struct {
	ID           string `json:"id"`
	DisplayName  string `json:"display_name"`
	UserType     string `json:"user_type"` // human|machine
	Role         string `json:"role"`      // admin|writer (global)
	ProjectScope string `json:"project_scope,omitempty"`
	// PrimaryMachineID is the machine that claims the work items this user
	// executes; empty while they have registered none.
	PrimaryMachineID string `json:"primary_machine_id,omitempty"`
}

// UserSummary is one row of the user search (GET
// /api/v1/users/search, polyforge#286): a human user's id, display
// name and type — never the email, the global role or the keys.
type UserSummary struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
	UserType    string `json:"user_type"`
}

// ProjectMemberContact is one row of the project member face (GET
// /api/v1/projects/{id}/members): a human co-member's id and display
// name, nothing else — no type, role or count.
type ProjectMemberContact struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
}

// ProjectMemberContacts is the project member face's answer.
type ProjectMemberContacts struct {
	Contacts []ProjectMemberContact `json:"contacts"`
}

// ProjectDeleteResult is the hard-delete answer (DELETE
// /api/v1/projects/{id}, plain or ?dry_run=1): the deleted (or
// to-be-deleted) project's id and name, its work-item count, and whether
// the request was a dry run (the checks ran, nothing was written).
type ProjectDeleteResult struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	WorkItems int    `json:"work_items"`
	DryRun    bool   `json:"dry_run"`
}

// User (reference.md §4.1).
type User struct {
	ID          string     `json:"id"`
	DisplayName string     `json:"display_name"`
	Email       string     `json:"email"`
	Role        string     `json:"role"`      // admin|writer
	UserType    string     `json:"user_type"` // human|machine
	APITokens   []APIToken `json:"api_tokens"`
	CreatedAt   string     `json:"created_at"`
}

type APIToken struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	CreatedAt string `json:"created_at"`
}

// Memory (06).
type Memory struct {
	ID         string   `json:"id"`
	Project    string   `json:"project"`
	Type       string   `json:"type"`
	Content    string   `json:"content"`
	Tags       []string `json:"tags"`
	Visibility string   `json:"visibility"` // admin|private|project|team|public
	CreatedAt  string   `json:"created_at"`
	UpdatedAt  string   `json:"updated_at"`
	Related    []string `json:"related_memory_ids"`
	WorkItemID string   `json:"work_item_id,omitempty"`
}

// ListResponse is the envelope for list endpoints.
type ListResponse[T any] struct {
	Items  []T     `json:"items"`
	Total  int     `json:"total"`
	Cursor *string `json:"cursor,omitempty"`
}

// ---------------------------------------------------------------------------
// Admin and machines wire bodies: the aihub client encodes and the server
// decodes (requests), or the reverse (answers), the same type.

// UserCreateRequest is the M1 create body. v1 field: user_type
// (human|machine), not v0's "kind".
type UserCreateRequest struct {
	DisplayName string `json:"display_name"`
	Email       string `json:"email,omitempty"` // required for human users (CORE-400 otherwise)
	UserType    string `json:"user_type,omitempty"`
	Role        string `json:"role,omitempty"` // writer|admin
}

// UserPatchRequest is the M1 PATCH body.
type UserPatchRequest struct {
	DisplayName string `json:"display_name,omitempty"`
	Role        string `json:"role,omitempty"`
}

// APIKeyCreateRequest is the M2 mint body (plaintext returned exactly
// once by the server).
type APIKeyCreateRequest struct {
	UserID    string  `json:"user_id"`
	Name      string  `json:"name,omitempty"`
	ProjectID *string `json:"project_id,omitempty"`
}

// ProjectCreateRequest is the M3 create body.
type ProjectCreateRequest struct {
	Name        string        `json:"name"`
	Description string        `json:"description,omitempty"`
	Repos       []ProjectRepo `json:"repos,omitempty"` // task-repo inventory (served back on every claim)
}

// ProjectPatchRequest is the PATCH /api/v1/projects/{id} body:
// `members` is an explicit UPSERT list (not a wholesale replacement),
// `remove_members` an explicit remove list, and `repos` replaces the
// whole task-repo inventory (every entry named by the caller).
type ProjectPatchRequest struct {
	Description   *string          `json:"description,omitempty"`
	Members       *[]ProjectMember `json:"members,omitempty"`
	RemoveMembers *[]string        `json:"remove_members,omitempty"`
	Repos         *[]ProjectRepo   `json:"repos,omitempty"`
	MaxRunning    *int             `json:"max_running,omitempty"`
}

// MachineHeartbeat is the POST /api/v1/machines/heartbeat body: machine
// identity plus the daemon's live projection. No client timestamp — the
// server stamps last_heartbeat_at itself (single clock, no skew).
// live_wi_ids carries NO omitempty: every heartbeat restates the full
// projection (an idle daemon sends []), because the server treats an
// absent field as keep-old and a held-back empty list would leave ghost
// WI ids in the machines read face forever.
type MachineHeartbeat struct {
	MachineID      string   `json:"machine_id"`
	RuntimeVersion string   `json:"runtime_version,omitempty"`
	Mode           string   `json:"mode,omitempty"`
	LiveWIIDs      []string `json:"live_wi_ids"`
	// machine identity: the daemon's Ed25519 public key
	// (base64), its launcher kind, the desired role, and its capability
	// card. An old-shape heartbeat carries none of them and is treated as
	// having no cross-machine capability (absent field, no branch).
	PublicKey  string          `json:"public_key,omitempty"`
	Launcher   string          `json:"launcher,omitempty"`
	Role       string          `json:"role,omitempty"`
	Force      bool            `json:"force,omitempty"`
	Capability *CapabilityCard `json:"capability,omitempty"`
	// Live is the station's live summary (fleet.go, polyforge#286 dev.31):
	// sent only to an AIHub whose heartbeat answer carried
	// TelemetryVersion; absent = this machine reports none.
	Live *MachineLive `json:"live,omitempty"`
}

// MachineHeartbeatResult is the heartbeat answer (the daemon heartbeats
// with its operator-issued credential; registration mints no user and
// issues no key). OperatorID is the machine's one identity.
type MachineHeartbeatResult struct {
	Registered bool   `json:"registered"` // true only on the first call
	MachineID  string `json:"machine_id"`
	OperatorID string `json:"operator_id"`
	// coordination state: a daemon whose response lacks
	// MachineFaceVersion disables the cross-machine face (old hub).
	MachineFaceVersion int    `json:"machine_face_version,omitempty"`
	Role               string `json:"role,omitempty"`
	MultiMachine       bool   `json:"multi_machine,omitempty"`
	Superseded         bool   `json:"superseded,omitempty"`
	SupersededBy       string `json:"superseded_by,omitempty"`
	InteractiveRefused string `json:"interactive_refused,omitempty"`
	// TelemetryVersion (fleet.go): this AIHub keeps the live summary a
	// heartbeat carries; absent (an older AIHub) = send none.
	TelemetryVersion int `json:"telemetry_version,omitempty"`
}

// MachineStatus is one GET /api/v1/machines row (admin read face): the
// stored liveness projection plus the server-computed stale boolean and
// age. An unparseable last_heartbeat_at reports stale=false with no age
// — "cannot judge" is not "dead".
type MachineStatus struct {
	ID                  string   `json:"id"`
	RuntimeVersion      string   `json:"runtime_version,omitempty"`
	Mode                string   `json:"mode,omitempty"`
	LiveWIIDs           []string `json:"live_wi_ids"`
	LastHeartbeatAt     string   `json:"last_heartbeat_at"`
	HeartbeatAgeSeconds *int64   `json:"heartbeat_age_seconds,omitempty"`
	Stale               bool     `json:"stale"`
	// identity projection.
	PublicKey  string `json:"public_key,omitempty"`
	Launcher   string `json:"launcher,omitempty"`
	Role       string `json:"role,omitempty"`
	OperatorID string `json:"operator_id,omitempty"`
}

// MachinesList is the GET /api/v1/machines answer.
type MachinesList struct {
	Count             int             `json:"count"`
	Machines          []MachineStatus `json:"machines"`
	StaleAfterSeconds int64           `json:"stale_after_seconds"`
}

// ---------------------------------------------------------------------------
// Session model wire types (docs/design/polyforge-vnext/reference.md §3).

// SessionClaim is the v1.5 claim/attach response envelope. The
// session_id is a SECRET minted by the daemon; it is never echoed here —
// only its public fingerprint travels (B3 identity/credential split).
type SessionClaim struct {
	WorkItemID         string        `json:"work_item_id"`
	SessionFingerprint string        `json:"session_fingerprint"`
	MachineID          string        `json:"machine_id"`
	BundleName         string        `json:"bundle_name"`
	ClaimedAt          string        `json:"claimed_at"`
	Repos              []ProjectRepo `json:"repos,omitempty"`
	// SealedHead/SealedMachine are the parked verdict's recorded capsule
	// head and the machine that sealed it (v2-converge §7); empty unless
	// the WI was last closed parked with a head. A claim by another
	// machine must find exactly this head in its clone or refuse.
	SealedHead    string `json:"sealed_head,omitempty"`
	SealedMachine string `json:"sealed_machine,omitempty"`
}

// SessionClaimResponse wraps SessionClaim plus the full WorkItem.
type SessionClaimResponse struct {
	Claim    SessionClaim `json:"claim"`
	WorkItem WorkItem     `json:"work_item"`
}

// SessionClaimRequest is the CAS claim body. session_id is the
// client-minted secret, journaled durably BEFORE this call (B1); it is
// also the replay key (a repeat by the holding session answers the same
// claim).
type SessionClaimRequest struct {
	WorkItemID string `json:"work_item_id"`
	SessionID  string `json:"session_id"`
	MachineID  string `json:"machine_id"`
	// LanePin (polyforge#286 dev.31) backfills the pin of a work item
	// created without one: written inside the claim's own transaction
	// only on its FIRST claim and only while the work item has no pin
	// (validated as a create's pin); otherwise ignored.
	LanePin *LanePin `json:"lane_pin,omitempty"`
}

// ForceEndSessionRequest is the force-end body (reason required; it lands
// in the session_superseded audit event). HolderOffline is a project
// writer's evidence that the holder went silent; AIHub checks it against
// its own record in the force-end's transaction, and checks it for any
// caller that sends it.
type ForceEndSessionRequest struct {
	Reason        string         `json:"reason"`
	HolderOffline *HolderOffline `json:"holder_offline,omitempty"`
}

// HolderOffline names the session a caller saw held by a silent machine:
// a session or machine other than these is refused SESSION_CHANGED, a
// heartbeat younger than the hub's stale threshold HOLDER_NOT_OFFLINE.
type HolderOffline struct {
	ExpectMachine      string `json:"expect_machine"`
	SessionFingerprint string `json:"session_fingerprint"`
}

// ResumeParkedRequest is the resume-parked door's body. AcceptLostWork
// is the human's explicit acceptance that the work the sealing machine
// never pushed is lost: the door then clears the parked seal (the
// recorded head and machine, see SessionClaim.SealedHead) so a claim on
// any machine continues from the chain aihub holds.
//
// Basis and MachineID are server-set, never read from the wire: the hub
// sets Basis to "holder_operator" and MachineID to the holder machine
// only when holding that machine is the caller's sole basis,
// and the wi_resumed event then records both.
type ResumeParkedRequest struct {
	// To is where the parked work item goes: ready (another round) or
	// draft (a new direction: its plan is rewritten).
	To             string `json:"to"`
	AcceptLostWork bool   `json:"accept_lost_work,omitempty"`
	// Note rides the wi_resumed event (at most ResumeNoteMaxRunes).
	Note      string `json:"note,omitempty"`
	Basis     string `json:"-"`
	MachineID string `json:"-"`
}

// ResumeNoteMaxRunes bounds a resume-parked note.
const ResumeNoteMaxRunes = 500

// TransitionRequest is the body of POST /work-items/{id}/transition and
// of a PATCH's transition field: a preparation move between draft,
// needs_owner and ready on a work item no session holds, compare-and-set
// on From.
type TransitionRequest struct {
	From string `json:"from"`
	To   string `json:"to"`
	Note string `json:"note,omitempty"`
	// Approve makes the move a maintainer's approval (an AI-filed work
	// item allowed to start, a release confirmed): only a project
	// maintainer or an admin may send it.
	Approve bool `json:"approve,omitempty"`
	// Basis is server-set, never read from the wire: what the caller's
	// right to the move rested on, recorded on its event.
	Basis string `json:"-"`
}

// BasisHolderOperator is the decision basis recorded when the holder
// machine's current operator is the caller's only right on a parked
// work item's resume or cancel door.
const BasisHolderOperator = "holder_operator"

// The bases a work-item decision rests on, recorded on its event so a
// reader (a release gate, a co-sign check) trusts the hub's judgement
// instead of re-deriving the caller's role.
const (
	BasisAdmin      = "admin"
	BasisMaintainer = "maintainer"
	BasisReporter   = "reporter"
	// BasisWriter: a project writer's prep move, a host's own call.
	BasisWriter = "writer"
	// BasisHolderOffline: a project writer's force-end of a session whose
	// machine AIHub itself saw go silent.
	BasisHolderOffline = "holder_offline"
)

// WrapRequest is the hub wrap door's body (a work item with no bundle):
// Note lands in the work_item_closed event.
type WrapRequest struct {
	Note string `json:"note,omitempty"`
}

// AttrsWriteRequest is the body of PATCH /work-items/{id}/attrs (workflow
// contract 1): one top-level attrs key written whole (Value, one JSON
// document; null deletes the key), on a work item of any status. If
// fences it: each attrs path (dot-separated, ^[a-z0-9_]+(\.[a-z0-9_]+)*$)
// must hold the JSON value it names (an absent path reads as null), else
// the write is CORE-409 ATTRS_IF_MISMATCH and nothing is written.
// OwnerMessage, when the write carries out the owner's word, rides the
// write's attrs_written event verbatim. Reachability: a signed machine
// request — the daemon's key; a step reaches it only through the daemon
// (`pf step hub attrs`), never directly.
type AttrsWriteRequest struct {
	Key          string                     `json:"key"`
	Value        json.RawMessage            `json:"value"`
	If           map[string]json.RawMessage `json:"if,omitempty"`
	OwnerMessage *OwnerMessage              `json:"owner_message,omitempty"`
}

// OwnerMessage is the owner message a write carries out: its words
// verbatim, its writer and its stamp (the daemon copies them from the
// step's own asks record; nothing reads the words).
type OwnerMessage struct {
	Words string `json:"words"`
	By    string `json:"by"`
	At    string `json:"at"`
}

// CancelRequest is the optional body of POST /work-items/{id}/cancel:
// the owner's verbatim reason and the owner message it rests on (its
// stamp; a daemon carrying out an `intent: cancel`) ride the
// work_item_canceled event. An empty body is the plain cancel. Basis and
// MachineID are server-set, never read from the wire (see
// ResumeParkedRequest).
type CancelRequest struct {
	Reason     string `json:"reason,omitempty"`
	QuestionID string `json:"question_id,omitempty"`
	Basis      string `json:"-"`
	MachineID  string `json:"-"`
}

// SessionAttachRequest resumes a paused WI under the SAME session (M3:
// same-machine restart resume; clean_pause WIs refuse attach).
type SessionAttachRequest struct {
	WorkItemID string `json:"work_item_id"`
	SessionID  string `json:"session_id"`
	MachineID  string `json:"machine_id"`
}

// SessionVerifyRequest is the compare-only body (B3: the hub stores only
// the hash and never returns the secret).
type SessionVerifyRequest struct {
	SessionID string `json:"session_id"`
}

// SessionVerifyResponse answers "is this session still the holder" plus
// the public audit fields a superseded daemon needs to self-diagnose.
type SessionVerifyResponse struct {
	WorkItemID         string `json:"work_item_id"`
	Matches            bool   `json:"matches"`
	Status             string `json:"status"`
	CurrentFingerprint string `json:"current_fingerprint,omitempty"`
	CleanPause         bool   `json:"clean_pause"`
}

// SessionEndRequest replaces end-generation: fenced on the session hash,
// terminal verdict sets the status and clears the session row entirely.
type SessionEndRequest struct {
	SessionID string `json:"session_id"`
	Status    string `json:"status"` // wrapping|done|failed|parked|paused|draft
	Note      string `json:"note,omitempty"`
	// CleanPause rides the paused verdict only (merge amend: the atomic
	// pause transition — session KEPT, clean_pause set — is the M3 pause;
	// true = operator pause, restart must not auto-resume).
	CleanPause bool `json:"clean_pause,omitempty"`
	// HeadSHA rides the parked verdict only (v2-converge §7): the capsule
	// revision-chain head the sealing daemon holds locally after its
	// best-effort commit+push. aihub records it (with the session's
	// machine) so a continue never starts from a clone whose head is not
	// this one (the #116 stale-state hazard): the sealing daemon adopts it
	// from its quarantined scene, any other daemon refuses.
	HeadSHA string `json:"head_sha,omitempty"`
	// Attrs rides the done verdict only: business attrs
	// merged key by key into the work item's attrs in the same fenced
	// transaction (a null value deletes the key; every other attr stays).
	// The daemon's done close carries here the wrap attrs the lane's
	// steps registered (develop's landing record among them) and the
	// owner's waivers.
	// Any other verdict with attrs, and the reserved keys, are refused
	// (CORE-400).
	Attrs map[string]any `json:"attrs,omitempty"`
}

// SessionFingerprint derives the public handle from the secret:
// hex(sha256(session_id))[:16]. Both sides compute it identically; the hub
// stores the full hash and serves only the prefix on public surfaces.
func SessionFingerprint(sessionID string) string {
	sum := sha256.Sum256([]byte(sessionID))
	return hex.EncodeToString(sum[:])[:16]
}

// SessionHashHex is the at-rest form: hex(sha256(session_id)).
func SessionHashHex(sessionID string) string {
	sum := sha256.Sum256([]byte(sessionID))
	return hex.EncodeToString(sum[:])
}

// HeaderIdempotency answers a work-item create that carried an
// idempotency_key: IdempotencyCreated (201, filed now) or
// IdempotencyReplayed (200, the earlier work item the key names, nothing
// written). An AIHub that predates the key sends neither.
const (
	HeaderIdempotency   = "X-Pf-Idempotency"
	IdempotencyCreated  = "created"
	IdempotencyReplayed = "replayed"
)

// VersionResponse is GET /api/v1/version's answer: the AIHub binary's
// build version (internal/version.Version), so a host can tell whether its
// AIHub is new enough before it relies on that AIHub's routes.
type VersionResponse struct {
	Version string `json:"version"`
}
