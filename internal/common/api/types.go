// Package api is the wire contract between the AIHub server and its clients. The JSON tags are wire-stable.
package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
)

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
	// Source is who filed it, stamped by the station at create and never
	// changed; an older row may say schedule:<name>.
	Source    string  `json:"source"`
	CreatedAt string  `json:"created_at"`
	UpdatedAt string  `json:"updated_at"`
	ClosedAt  *string `json:"closed_at"`
	// LeaseProjection is this ticket's own landing-lock queue state; absent
	// = no evidence, never "the lock is free".
	LeaseProjection *LeaseProjection `json:"landing_lock,omitempty"`
	// LanePin is omitted when none was written.
	LanePin *LanePin `json:"lane_pin,omitempty"`
}

// WorkItemSummary is one row of the summary list: no bodies, which would
// make a list of a few hundred items megabytes. The JSON tags are WorkItem's
// own, so a reader treats both rows alike.
type WorkItemSummary struct {
	ID          string  `json:"id"`
	Slug        string  `json:"slug"`
	Seq         int64   `json:"seq"`
	ProjectName string  `json:"project"`
	Goal        string  `json:"goal"`
	Status      string  `json:"status"`
	Priority    string  `json:"priority"`
	ParentID    *string `json:"parent_id"`
	Reporter    string  `json:"reporter"`
	Assignee    *string `json:"assignee"`
	BundleName  *string `json:"bundle_name"`
	Source      string  `json:"source"`
	CreatedAt   string  `json:"created_at"`
	UpdatedAt   string  `json:"updated_at"`
	ClosedAt    *string `json:"closed_at"`
	// SessionFingerprint is the current session's public handle, never the
	// secret or its hash.
	SessionFingerprint string           `json:"session_fingerprint,omitempty"`
	SessionMachine     string           `json:"session_machine,omitempty"`
	SessionStartedAt   string           `json:"session_started_at,omitempty"`
	LeaseProjection    *LeaseProjection `json:"landing_lock,omitempty"`
	// WaitingOn: a cleared one is stored as null or as "", both omitted here.
	WaitingOn string `json:"waiting_on,omitempty"`
	// WaitingFor is derived: the unfinished blockers of a ready work item.
	WaitingFor   []WaitingBlocker `json:"waiting_for,omitempty"`
	ContentFacts ContentFacts     `json:"content_facts"`
	// ChildCount counts children of any status, detached ones left out. A
	// work item with children is an epic: there is no kind column.
	ChildCount int `json:"child_count"`
}

// WaitingBlocker is one unfinished blocker. Via is "child" for a child of a
// bundle-bound parent and omitted for a `blocks` dependency edge.
type WaitingBlocker struct {
	Slug   string `json:"slug"`
	Status string `json:"status"`
	Via    string `json:"via,omitempty"`
}

type ContentFacts struct {
	Acceptance bool `json:"acceptance"`
	Analysis   bool `json:"analysis"`
}

// DisplayName is for people; API paths, capsule.json and state.json keys keep the id.
func DisplayName(slug, id string) string {
	if slug != "" {
		return slug
	}
	return id
}

// PathName is the path- and ref-safe name "<project>-<seq>" of the capsule
// directory and the delivery branch: "#" is a zsh EXTENDED_GLOB character and
// starts a URL fragment. A project name has no "#", so the seq is always what
// follows the last "-". A slug of another shape never becomes a path or ref
// component: the id is the answer.
func PathName(slug, id string) string {
	if slugShape.MatchString(slug) {
		return strings.Replace(slug, "#", "-", 1)
	}
	return id
}

// slugShape: a project name as core/admin.go accepts it, and a decimal seq.
var slugShape = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,39}#[0-9]+$`)

// The legal transitions between statuses are conformance/tables/wi-status.json; core/wistatus.go judges them.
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

// Statuses is in display order.
var Statuses = []string{StatusDraft, StatusNeedsOwner, StatusReady, StatusRunning, StatusPaused,
	StatusParked, StatusWrapping, StatusDone, StatusCanceled, StatusFailed}

func ValidStatus(s string) bool {
	for _, v := range Statuses {
		if v == s {
			return true
		}
	}
	return false
}

// Who filed a work item. Nothing files a SourceSchedulePrefix + name any more; older rows keep it.
const (
	SourceHuman          = "human"
	SourceAI             = "ai"
	SourceButler         = "butler"
	SourceSchedulePrefix = "schedule:"
)

// ValidSource answers whether a create may file with source s.
func ValidSource(s string) bool {
	return s == SourceHuman || s == SourceAI || s == SourceButler
}

// KnownSource also accepts what only an older row carries: schedule: and a
// name under the lane name rule.
func KnownSource(s string) bool {
	if ValidSource(s) {
		return true
	}
	name, ok := strings.CutPrefix(s, SourceSchedulePrefix)
	return ok && WorkflowNameRe.MatchString(name)
}

// Only KindBlocks holds a work item back.
const (
	KindBlocks     = "blocks"
	KindSupersedes = "supersedes"
	KindRelated    = "related"
	KindFixes      = "fixes"
	KindFollowsUp  = "follows_up"
)

// ClaimForKey is the reserved attrs key naming whose host should claim a
// work item and why: {"user":"<usr_id>","reason":"fixes:<culprit>"}.
// Only a step whose lane lists it in hub.attrs writes it (through the
// station); the hub clears it at the claim.
const ClaimForKey = "claim_for"

// CurrentStepKey is the reserved attrs key of a held work item's current step
// {"step","since","machine","last"?}: written only by the daemon holding its
// session, cleared by the hub when the session ends. last
// {"step","outcome","ended_at"} is how the step before it ended.
const CurrentStepKey = "current_step"

// StepOutcomes are the values of current_step.last.outcome.
var StepOutcomes = []string{"done", "fixup", "fail", "rewind"}

const (
	PriorityUrgent = "urgent"
	PriorityHigh   = "high"
	PriorityNormal = "normal"
	PriorityLow    = "low"
)

// StepParamsKey is the reserved attrs key of a not yet claimed work item's step params:
// {"<step-id>": {"<param>": {"value": …, "at": <write time>}}}. The daemon's
// machine-signed attrs route is the one writer (a create cannot plant it);
// the claim merges them into the capsule and clears the key only once that
// publish succeeded.
const StepParamsKey = "step_params"

// A deactivated project is read-only and hidden from the default lists; only the hard delete removes data.
const (
	ProjectStatusActive      = "active"
	ProjectStatusDeactivated = "deactivated"
)

type Project struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	// Status is ProjectStatusActive or ProjectStatusDeactivated.
	Status    string          `json:"status"`
	Repos     []ProjectRepo   `json:"repos"`
	Members   []ProjectMember `json:"members"`
	CreatedAt string          `json:"created_at"`
	UpdatedAt string          `json:"updated_at"`
	// MaxRunning caps the project's running and wrapping work items: a claim
	// past it is refused CLAIM_HELD. At least 1 on a store that has the column.
	MaxRunning int `json:"max_running,omitempty"`
	// Settings is a JSON object; a project list omits it.
	Settings json.RawMessage `json:"settings,omitempty"`
	// SettingsRev is the compare-and-swap revision of Settings: 0 until set.
	SettingsRev int `json:"settings_rev"`
}

type ProjectRepo struct {
	Name        string `json:"name"`
	URL         string `json:"url"`
	Description string `json:"description,omitempty"`
}

// ProjectMember: DisplayName and UserType are answered only; the server
// ignores them in a PATCH.
type ProjectMember struct {
	UserID      string `json:"user_id"`
	Role        string `json:"role"` // maintainer|writer|viewer
	DisplayName string `json:"display_name,omitempty"`
	UserType    string `json:"user_type,omitempty"` // human|machine
}

// Me is the calling key's user and scope: ProjectScope is the one project the key is limited to, absent = unscoped.
type Me struct {
	ID           string `json:"id"`
	DisplayName  string `json:"display_name"`
	UserType     string `json:"user_type"` // human|machine
	Role         string `json:"role"`      // admin|writer (global)
	ProjectScope string `json:"project_scope,omitempty"`
	// PrimaryMachineID is the machine that claims this user's work items;
	// empty while they have registered none.
	PrimaryMachineID string `json:"primary_machine_id,omitempty"`
}

// UserSummary is one row of the user search: never the email, the global role or the keys.
type UserSummary struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
	UserType    string `json:"user_type"`
}

// ProjectMemberContact is a human co-member as any member sees one: no type, role or count.
type ProjectMemberContact struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
}

type ProjectMemberContacts struct {
	Contacts []ProjectMemberContact `json:"contacts"`
}

// ProjectDeleteResult answers the hard delete. DryRun: the checks ran, nothing was written.
type ProjectDeleteResult struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	WorkItems int    `json:"work_items"`
	DryRun    bool   `json:"dry_run"`
}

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

type ListResponse[T any] struct {
	Items  []T     `json:"items"`
	Total  int     `json:"total"`
	Cursor *string `json:"cursor,omitempty"`
}

// Admin and machine bodies.

type UserCreateRequest struct {
	DisplayName string `json:"display_name"`
	Email       string `json:"email,omitempty"` // required for human users (CORE-400 otherwise)
	UserType    string `json:"user_type,omitempty"`
	Role        string `json:"role,omitempty"` // writer|admin
}

type UserPatchRequest struct {
	DisplayName string `json:"display_name,omitempty"`
	Role        string `json:"role,omitempty"`
}

// The minted plaintext is returned exactly once.
type APIKeyCreateRequest struct {
	UserID    string  `json:"user_id"`
	Name      string  `json:"name,omitempty"`
	ProjectID *string `json:"project_id,omitempty"`
}

type ProjectCreateRequest struct {
	Name        string        `json:"name"`
	Description string        `json:"description,omitempty"`
	Repos       []ProjectRepo `json:"repos,omitempty"` // served back on every claim
}

// ProjectPatchRequest: Members is an upsert list, not a replacement;
// RemoveMembers removes; Repos replaces the whole inventory.
type ProjectPatchRequest struct {
	Description   *string          `json:"description,omitempty"`
	Members       *[]ProjectMember `json:"members,omitempty"`
	RemoveMembers *[]string        `json:"remove_members,omitempty"`
	Repos         *[]ProjectRepo   `json:"repos,omitempty"`
	MaxRunning    *int             `json:"max_running,omitempty"`
}

// ProjectSettingsRequest: ExpectedRev is the revision the writer read.
type ProjectSettingsRequest struct {
	Settings    json.RawMessage `json:"settings"`
	ExpectedRev int             `json:"expected_rev"`
}

// MachineHeartbeat carries no client timestamp: the server stamps the beat
// itself. live_wi_ids has no omitempty: the server reads an absent field as
// keep-old, so an idle daemon must send [] or ghost ids stay in the machines
// list forever.
type MachineHeartbeat struct {
	MachineID      string   `json:"machine_id"`
	RuntimeVersion string   `json:"runtime_version,omitempty"`
	Mode           string   `json:"mode,omitempty"`
	LiveWIIDs      []string `json:"live_wi_ids"`
	// PublicKey is Ed25519, base64. A heartbeat without these fields has no
	// cross-machine capability.
	PublicKey  string          `json:"public_key,omitempty"`
	Launcher   string          `json:"launcher,omitempty"`
	Role       string          `json:"role,omitempty"`
	Force      bool            `json:"force,omitempty"`
	Capability *CapabilityCard `json:"capability,omitempty"`
	// Live is sent only to an AIHub whose heartbeat answer carried
	// TelemetryVersion; absent = this machine reports none.
	Live *MachineLive `json:"live,omitempty"`
}

// MachineHeartbeatResult: OperatorID is the machine's one identity; registration mints no user and issues no key.
type MachineHeartbeatResult struct {
	Registered bool   `json:"registered"` // true only on the first call
	MachineID  string `json:"machine_id"`
	OperatorID string `json:"operator_id"`
	// A daemon whose answer lacks MachineFaceVersion turns the
	// cross-machine face off.
	MachineFaceVersion int    `json:"machine_face_version,omitempty"`
	Role               string `json:"role,omitempty"`
	MultiMachine       bool   `json:"multi_machine,omitempty"`
	Superseded         bool   `json:"superseded,omitempty"`
	SupersededBy       string `json:"superseded_by,omitempty"`
	InteractiveRefused string `json:"interactive_refused,omitempty"`
	// TelemetryVersion absent = send no live summary.
	TelemetryVersion int `json:"telemetry_version,omitempty"`
}

// MachineStatus is the admin's machine row. An unparseable last_heartbeat_at
// reports stale=false with no age: "cannot judge" is not "dead".
type MachineStatus struct {
	ID                  string   `json:"id"`
	RuntimeVersion      string   `json:"runtime_version,omitempty"`
	Mode                string   `json:"mode,omitempty"`
	LiveWIIDs           []string `json:"live_wi_ids"`
	LastHeartbeatAt     string   `json:"last_heartbeat_at"`
	HeartbeatAgeSeconds *int64   `json:"heartbeat_age_seconds,omitempty"`
	Stale               bool     `json:"stale"`
	PublicKey           string   `json:"public_key,omitempty"`
	Launcher            string   `json:"launcher,omitempty"`
	Role                string   `json:"role,omitempty"`
	OperatorID          string   `json:"operator_id,omitempty"`
}

type MachinesList struct {
	Count             int             `json:"count"`
	Machines          []MachineStatus `json:"machines"`
	StaleAfterSeconds int64           `json:"stale_after_seconds"`
}

// SessionClaim answers a claim or attach. The session_id is a secret the
// daemon minted: it is never echoed, only its public fingerprint travels.
type SessionClaim struct {
	WorkItemID         string        `json:"work_item_id"`
	SessionFingerprint string        `json:"session_fingerprint"`
	MachineID          string        `json:"machine_id"`
	BundleName         string        `json:"bundle_name"`
	ClaimedAt          string        `json:"claimed_at"`
	Repos              []ProjectRepo `json:"repos,omitempty"`
	// SealedHead and SealedMachine are the capsule head a parked verdict
	// recorded and the machine that sealed it; empty unless the work item
	// was last closed parked with a head. Another machine's claim must find
	// exactly this head in its clone or refuse.
	SealedHead    string `json:"sealed_head,omitempty"`
	SealedMachine string `json:"sealed_machine,omitempty"`
}

type SessionClaimResponse struct {
	Claim    SessionClaim `json:"claim"`
	WorkItem WorkItem     `json:"work_item"`
}

// SessionClaimRequest's session_id is the client-minted secret, journaled
// durably before this call; a repeat by the holding session answers the same
// claim.
type SessionClaimRequest struct {
	WorkItemID string `json:"work_item_id"`
	SessionID  string `json:"session_id"`
	MachineID  string `json:"machine_id"`
	// LanePin is written only on the work item's first claim and only while
	// it has no pin, in the claim's own transaction; otherwise ignored.
	LanePin *LanePin `json:"lane_pin,omitempty"`
}

// ForceEndSessionRequest needs a reason; it lands in the session_superseded
// event. HolderOffline is a project writer's evidence that the holder went
// silent; AIHub checks it against its own record for any caller that sends it.
type ForceEndSessionRequest struct {
	Reason        string         `json:"reason"`
	HolderOffline *HolderOffline `json:"holder_offline,omitempty"`
}

// HolderOffline names the session a caller saw held by a silent machine: any
// other session or machine is refused SESSION_CHANGED, a heartbeat younger
// than the hub's stale threshold HOLDER_NOT_OFFLINE.
type HolderOffline struct {
	ExpectMachine      string `json:"expect_machine"`
	SessionFingerprint string `json:"session_fingerprint"`
}

// ResumeParkedRequest: AcceptLostWork is a person's word that the work the
// sealing machine never pushed is lost; the parked seal is then cleared so a
// claim on any machine continues from the chain aihub holds.
//
// Basis and MachineID are set by the server, never read from the wire: only
// when holding that machine is the caller's sole basis; the wi_resumed event
// records both.
type ResumeParkedRequest struct {
	// To is ready (another round) or draft (its plan is rewritten).
	To             string `json:"to"`
	AcceptLostWork bool   `json:"accept_lost_work,omitempty"`
	// Note rides the wi_resumed event.
	Note      string `json:"note,omitempty"`
	Basis     string `json:"-"`
	MachineID string `json:"-"`
}

const ResumeNoteMaxRunes = 500

// TransitionRequest moves a work item no session holds between draft,
// needs_owner and ready, compare-and-set on From.
type TransitionRequest struct {
	From string `json:"from"`
	To   string `json:"to"`
	Note string `json:"note,omitempty"`
	// Approve makes the move a maintainer's approval (an AI-filed work item
	// allowed to start, a release confirmed): maintainers and admins only.
	Approve bool `json:"approve,omitempty"`
	// Basis is set by the server, never read from the wire: what the caller's
	// right to the move rested on, recorded on its event.
	Basis string `json:"-"`
}

// BasisHolderOperator: operating the holder machine is the caller's only
// right to resume or cancel a parked work item.
const BasisHolderOperator = "holder_operator"

// The bases a decision rests on, recorded on its event so a reader (a release
// gate, a co-sign check) need not re-derive the caller's role.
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

// WrapRequest is for a work item with no bundle or a parked one; Note lands in the work_item_closed event.
type WrapRequest struct {
	Note string `json:"note,omitempty"`
}

// AttrsWriteRequest writes one top-level attrs key whole (null deletes it), on
// a work item of any status. Each If path (dot-separated,
// ^[a-z0-9_]+(\.[a-z0-9_]+)*$) must hold the JSON value it names, an absent
// path reading as null, else ATTRS_IF_MISMATCH and nothing is written.
// OwnerMessage rides the attrs_written event. Reachability: a signed machine
// request; a step agent gets here only through its daemon.
type AttrsWriteRequest struct {
	Key          string                     `json:"key"`
	Value        json.RawMessage            `json:"value"`
	If           map[string]json.RawMessage `json:"if,omitempty"`
	OwnerMessage *OwnerMessage              `json:"owner_message,omitempty"`
}

// OwnerMessage is the owner's words verbatim, copied by the daemon from the
// step's own asks record; nothing interprets the words.
type OwnerMessage struct {
	Words string `json:"words"`
	By    string `json:"by"`
	At    string `json:"at"`
}

// CancelRequest may be empty: the plain cancel. Reason and QuestionID (the
// owner message it rests on) ride the work_item_canceled event. Basis and
// MachineID are set by the server, never read from the wire (see
// ResumeParkedRequest).
type CancelRequest struct {
	Reason     string `json:"reason,omitempty"`
	QuestionID string `json:"question_id,omitempty"`
	Basis      string `json:"-"`
	MachineID  string `json:"-"`
}

// SessionAttachRequest resumes a paused work item under the same session, on the same machine; a clean pause refuses it.
type SessionAttachRequest struct {
	WorkItemID string `json:"work_item_id"`
	SessionID  string `json:"session_id"`
	MachineID  string `json:"machine_id"`
}

// SessionVerifyRequest: the hub stores only the hash and never returns the secret, so it can only compare.
type SessionVerifyRequest struct {
	SessionID string `json:"session_id"`
}

// SessionVerifyResponse also carries what a superseded daemon needs to see why it lost the session.
type SessionVerifyResponse struct {
	WorkItemID         string `json:"work_item_id"`
	Matches            bool   `json:"matches"`
	Status             string `json:"status"`
	CurrentFingerprint string `json:"current_fingerprint,omitempty"`
	CleanPause         bool   `json:"clean_pause"`
}

// SessionEndRequest is fenced on the session hash; a terminal verdict clears the session.
type SessionEndRequest struct {
	SessionID string `json:"session_id"`
	Status    string `json:"status"` // wrapping|done|failed|parked|paused|draft
	Note      string `json:"note,omitempty"`
	// CleanPause rides the paused verdict only, which keeps the session:
	// true = an operator's pause, a restart must not resume it by itself.
	CleanPause bool `json:"clean_pause,omitempty"`
	// HeadSHA rides the parked verdict only: the capsule head the sealing
	// daemon holds after its best-effort push. A continue never starts from
	// a clone with another head: the sealing daemon adopts it from its
	// quarantined scene, any other daemon refuses.
	HeadSHA string `json:"head_sha,omitempty"`
	// Attrs rides the done verdict only: merged key by key in the same
	// fenced transaction (null deletes a key, every other attr stays). The
	// reserved keys, and attrs on another verdict, are refused.
	Attrs map[string]any `json:"attrs,omitempty"`
}

// SessionFingerprint is the secret's public handle; the hub and its clients must compute it alike.
func SessionFingerprint(sessionID string) string {
	sum := sha256.Sum256([]byte(sessionID))
	return hex.EncodeToString(sum[:])[:16]
}

// SessionHashHex is the at-rest form of the secret.
func SessionHashHex(sessionID string) string {
	sum := sha256.Sum256([]byte(sessionID))
	return hex.EncodeToString(sum[:])
}

// HeaderIdempotency answers a create that carried an idempotency_key:
// created now, or replayed (nothing written). An older AIHub sends neither.
const (
	HeaderIdempotency   = "X-Pf-Idempotency"
	IdempotencyCreated  = "created"
	IdempotencyReplayed = "replayed"
)
