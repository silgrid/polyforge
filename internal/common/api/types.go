package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
)

type WorkItem struct {
	ID              string           `json:"id"`
	Slug            string           `json:"slug"`
	Seq             int64            `json:"seq"`
	ProjectID       string           `json:"project_id"`
	ProjectName     string           `json:"project"`
	Goal            string           `json:"goal"`
	Content         *string          `json:"content"`
	ParentID        *string          `json:"parent_id"`
	Status          string           `json:"status"`
	Priority        string           `json:"priority"`
	Milestone       *string          `json:"milestone"`
	Labels          []string         `json:"labels"`
	Attrs           map[string]any   `json:"attrs"`
	Reporter        string           `json:"reporter"`
	Assignee        *string          `json:"assignee"`
	WaitingOn       *string          `json:"waiting_on"`
	BundleName      *string          `json:"bundle_name"`
	Source          string           `json:"source"`
	CreatedAt       string           `json:"created_at"`
	UpdatedAt       string           `json:"updated_at"`
	ClosedAt        *string          `json:"closed_at"`
	LeaseProjection *LeaseProjection `json:"landing_lock,omitempty"`
	LanePin         *LanePin         `json:"lane_pin,omitempty"`
}

type WorkItemSummary struct {
	ID                 string           `json:"id"`
	Slug               string           `json:"slug"`
	Seq                int64            `json:"seq"`
	ProjectName        string           `json:"project"`
	Goal               string           `json:"goal"`
	Status             string           `json:"status"`
	Priority           string           `json:"priority"`
	ParentID           *string          `json:"parent_id"`
	Reporter           string           `json:"reporter"`
	Assignee           *string          `json:"assignee"`
	BundleName         *string          `json:"bundle_name"`
	Source             string           `json:"source"`
	CreatedAt          string           `json:"created_at"`
	UpdatedAt          string           `json:"updated_at"`
	ClosedAt           *string          `json:"closed_at"`
	SessionFingerprint string           `json:"session_fingerprint,omitempty"`
	SessionMachine     string           `json:"session_machine,omitempty"`
	SessionStartedAt   string           `json:"session_started_at,omitempty"`
	LeaseProjection    *LeaseProjection `json:"landing_lock,omitempty"`
	WaitingOn          string           `json:"waiting_on,omitempty"`
	WaitingFor         []WaitingBlocker `json:"waiting_for,omitempty"`
	ContentFacts       ContentFacts     `json:"content_facts"`
	ChildCount         int              `json:"child_count"`
}

type WaitingBlocker struct {
	Slug   string `json:"slug"`
	Status string `json:"status"`
	Via    string `json:"via,omitempty"`
}

type ContentFacts struct {
	Acceptance bool `json:"acceptance"`
	Analysis   bool `json:"analysis"`
}

func DisplayName(slug, id string) string {
	if slug != "" {
		return slug
	}
	return id
}

// "#" is a zsh EXTENDED_GLOB character and starts a URL fragment.
func PathName(slug, id string) string {
	if slugShape.MatchString(slug) {
		return strings.Replace(slug, "#", "-", 1)
	}
	return id
}

var slugShape = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,39}#[0-9]+$`)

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

// In display order.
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

// Nothing files a SourceSchedulePrefix + name any more; older rows keep it.
const (
	SourceHuman          = "human"
	SourceAI             = "ai"
	SourceButler         = "butler"
	SourceSchedulePrefix = "schedule:"
)

func ValidSource(s string) bool {
	return s == SourceHuman || s == SourceAI || s == SourceButler
}

func KnownSource(s string) bool {
	if ValidSource(s) {
		return true
	}
	name, ok := strings.CutPrefix(s, SourceSchedulePrefix)
	return ok && WorkflowNameRe.MatchString(name)
}

const (
	KindBlocks     = "blocks"
	KindSupersedes = "supersedes"
	KindRelated    = "related"
	KindFixes      = "fixes"
	KindFollowsUp  = "follows_up"
)

const ClaimForKey = "claim_for"

const CurrentStepKey = "current_step"

var StepOutcomes = []string{"done", "fixup", "fail", "rewind"}

const (
	PriorityUrgent = "urgent"
	PriorityHigh   = "high"
	PriorityNormal = "normal"
	PriorityLow    = "low"
)

const StepParamsKey = "step_params"

const (
	ProjectStatusActive      = "active"
	ProjectStatusDeactivated = "deactivated"
)

type Project struct {
	ID          string          `json:"id"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Status      string          `json:"status"`
	Repos       []ProjectRepo   `json:"repos"`
	Members     []ProjectMember `json:"members"`
	CreatedAt   string          `json:"created_at"`
	UpdatedAt   string          `json:"updated_at"`
	MaxRunning  int             `json:"max_running,omitempty"`
	Settings    json.RawMessage `json:"settings,omitempty"`
	SettingsRev int             `json:"settings_rev"`
	DeletedAt   string          `json:"deleted_at,omitempty"`
}

type ProjectRepo struct {
	Name        string `json:"name"`
	URL         string `json:"url"`
	Description string `json:"description,omitempty"`
}

type ProjectMember struct {
	UserID      string `json:"user_id"`
	Role        string `json:"role"`
	DisplayName string `json:"display_name,omitempty"`
	UserType    string `json:"user_type,omitempty"`
}

type Me struct {
	ID               string `json:"id"`
	DisplayName      string `json:"display_name"`
	UserType         string `json:"user_type"`
	Role             string `json:"role"`
	ProjectScope     string `json:"project_scope,omitempty"`
	PrimaryMachineID string `json:"primary_machine_id,omitempty"`
}

type UserSummary struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
	UserType    string `json:"user_type"`
}

type ProjectMemberContact struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
}

type ProjectMemberContacts struct {
	Contacts []ProjectMemberContact `json:"contacts"`
}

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
	Role        string     `json:"role"`
	UserType    string     `json:"user_type"`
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
	Visibility string   `json:"visibility"`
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

type UserCreateRequest struct {
	DisplayName string `json:"display_name"`
	Email       string `json:"email,omitempty"`
	UserType    string `json:"user_type,omitempty"`
	Role        string `json:"role,omitempty"`
}

type UserPatchRequest struct {
	DisplayName string `json:"display_name,omitempty"`
	Role        string `json:"role,omitempty"`
}

type APIKeyCreateRequest struct {
	UserID    string  `json:"user_id"`
	Name      string  `json:"name,omitempty"`
	ProjectID *string `json:"project_id,omitempty"`
}

type ProjectCreateRequest struct {
	Name        string        `json:"name"`
	Description string        `json:"description,omitempty"`
	Repos       []ProjectRepo `json:"repos,omitempty"`
}

type ProjectPatchRequest struct {
	Description   *string          `json:"description,omitempty"`
	Members       *[]ProjectMember `json:"members,omitempty"`
	RemoveMembers *[]string        `json:"remove_members,omitempty"`
	Repos         *[]ProjectRepo   `json:"repos,omitempty"`
	MaxRunning    *int             `json:"max_running,omitempty"`
}

type ProjectSettingsRequest struct {
	Settings    json.RawMessage `json:"settings"`
	ExpectedRev int             `json:"expected_rev"`
}

// live_wi_ids has no omitempty: the server reads an absent field as keep-old, so an idle daemon must send [].
type MachineHeartbeat struct {
	MachineID      string          `json:"machine_id"`
	RuntimeVersion string          `json:"runtime_version,omitempty"`
	Mode           string          `json:"mode,omitempty"`
	LiveWIIDs      []string        `json:"live_wi_ids"`
	PublicKey      string          `json:"public_key,omitempty"`
	Launcher       string          `json:"launcher,omitempty"`
	Role           string          `json:"role,omitempty"`
	Force          bool            `json:"force,omitempty"`
	Capability     *CapabilityCard `json:"capability,omitempty"`
	Live           *MachineLive    `json:"live,omitempty"`
	// No omitempty either: null says nothing about the questions, [] that none waits.
	Questions []MachineQuestion `json:"questions"`
}

type MachineHeartbeatResult struct {
	Registered         bool   `json:"registered"`
	MachineID          string `json:"machine_id"`
	OperatorID         string `json:"operator_id"`
	MachineFaceVersion int    `json:"machine_face_version,omitempty"`
	Role               string `json:"role,omitempty"`
	MultiMachine       bool   `json:"multi_machine,omitempty"`
	Superseded         bool   `json:"superseded,omitempty"`
	SupersededBy       string `json:"superseded_by,omitempty"`
	InteractiveRefused string `json:"interactive_refused,omitempty"`
	TelemetryVersion   int    `json:"telemetry_version,omitempty"`
}

// An unparseable last_heartbeat_at is stale=false with no age: "cannot judge" is not "dead".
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

type SessionClaim struct {
	WorkItemID         string        `json:"work_item_id"`
	SessionFingerprint string        `json:"session_fingerprint"`
	MachineID          string        `json:"machine_id"`
	BundleName         string        `json:"bundle_name"`
	ClaimedAt          string        `json:"claimed_at"`
	Repos              []ProjectRepo `json:"repos,omitempty"`
	SealedHead         string        `json:"sealed_head,omitempty"`
	SealedMachine      string        `json:"sealed_machine,omitempty"`
}

type SessionClaimResponse struct {
	Claim    SessionClaim `json:"claim"`
	WorkItem WorkItem     `json:"work_item"`
}

type SessionClaimRequest struct {
	WorkItemID string   `json:"work_item_id"`
	SessionID  string   `json:"session_id"`
	MachineID  string   `json:"machine_id"`
	LanePin    *LanePin `json:"lane_pin,omitempty"`
}

type ForceEndSessionRequest struct {
	Reason        string         `json:"reason"`
	HolderOffline *HolderOffline `json:"holder_offline,omitempty"`
}

type HolderOffline struct {
	ExpectMachine      string `json:"expect_machine"`
	SessionFingerprint string `json:"session_fingerprint"`
}

type ResumeParkedRequest struct {
	To             string `json:"to"`
	AcceptLostWork bool   `json:"accept_lost_work,omitempty"`
	Note           string `json:"note,omitempty"`
	Basis          string `json:"-"`
	MachineID      string `json:"-"`
}

const ResumeNoteMaxRunes = 500

type TransitionRequest struct {
	From    string `json:"from"`
	To      string `json:"to"`
	Note    string `json:"note,omitempty"`
	Approve bool   `json:"approve,omitempty"`
	Basis   string `json:"-"`
}

const BasisHolderOperator = "holder_operator"

const (
	BasisAdmin         = "admin"
	BasisMaintainer    = "maintainer"
	BasisReporter      = "reporter"
	BasisWriter        = "writer"
	BasisHolderOffline = "holder_offline"
)

type WrapRequest struct {
	Note string `json:"note,omitempty"`
}

type AttrsWriteRequest struct {
	Key          string                     `json:"key"`
	Value        json.RawMessage            `json:"value"`
	If           map[string]json.RawMessage `json:"if,omitempty"`
	OwnerMessage *OwnerMessage              `json:"owner_message,omitempty"`
}

type OwnerMessage struct {
	Words string `json:"words"`
	By    string `json:"by"`
	At    string `json:"at"`
}

type CancelRequest struct {
	Reason     string `json:"reason,omitempty"`
	QuestionID string `json:"question_id,omitempty"`
	Basis      string `json:"-"`
	MachineID  string `json:"-"`
}

type SessionAttachRequest struct {
	WorkItemID string `json:"work_item_id"`
	SessionID  string `json:"session_id"`
	MachineID  string `json:"machine_id"`
}

type SessionVerifyRequest struct {
	SessionID string `json:"session_id"`
}

type SessionVerifyResponse struct {
	WorkItemID         string `json:"work_item_id"`
	Matches            bool   `json:"matches"`
	Status             string `json:"status"`
	CurrentFingerprint string `json:"current_fingerprint,omitempty"`
	CleanPause         bool   `json:"clean_pause"`
}

type SessionEndRequest struct {
	SessionID  string         `json:"session_id"`
	Status     string         `json:"status"`
	Note       string         `json:"note,omitempty"`
	CleanPause bool           `json:"clean_pause,omitempty"`
	HeadSHA    string         `json:"head_sha,omitempty"`
	Attrs      map[string]any `json:"attrs,omitempty"`
}

// The hub and its clients must compute it alike.
func SessionFingerprint(sessionID string) string {
	sum := sha256.Sum256([]byte(sessionID))
	return hex.EncodeToString(sum[:])[:16]
}

func SessionHashHex(sessionID string) string {
	sum := sha256.Sum256([]byte(sessionID))
	return hex.EncodeToString(sum[:])
}

const (
	HeaderIdempotency   = "X-Pf-Idempotency"
	IdempotencyCreated  = "created"
	IdempotencyReplayed = "replayed"
)
