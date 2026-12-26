package api

import "encoding/json"

// machines_face.go: the cross-machine wire contract.
// Machines register an Ed25519 identity through the existing heartbeat,
// opt into the machine face with a capability card, and exchange signed
// progress/artifact queries and their agents' mail through aihub.

// MachineFaceVersion is the version a daemon advertises in its heartbeat
// and aihub answers in the heartbeat result. A daemon whose heartbeat
// response lacks it disables the cross-machine face (old hub, no shim).
// 1: the query relay. 2: the agent directory and agent mail
// (agent_mail.go) beside it, and ai_drafted and the removal of a member in
// the chat. 3: images in a chat message (SendMessage.Images).
const MachineFaceVersion = 3

// Machine roles. Every user has at most one interactive machine; every
// other registered machine is a runner (it still answers queries).
const (
	MachineRoleInteractive = "interactive"
	MachineRoleRunner      = "runner"
)

// Launcher kinds reported by a daemon.
const (
	LauncherClaude         = "claude"
	LauncherPiWeb          = "pi-web"
	LauncherNonInteractive = "non-interactive"
)

// Machine face methods a capability card can advertise.
const (
	MethodProgressQuery = "progress.query"
	MethodArtifactRead  = "artifact.read"
)

// CapabilityCard is the heartbeat's capability block.
type CapabilityCard struct {
	Methods []string `json:"methods"`
	Version int      `json:"version"`
}

// FullCapability is the card a current daemon sends: it answers progress
// and artifact queries.
func FullCapability() CapabilityCard {
	return CapabilityCard{
		Methods: []string{MethodProgressQuery, MethodArtifactRead},
		Version: MachineFaceVersion,
	}
}

// Has reports whether the card advertises method.
func (c *CapabilityCard) Has(method string) bool {
	if c == nil {
		return false
	}
	for _, m := range c.Methods {
		if m == method {
			return true
		}
	}
	return false
}

// ProgressQuery is the signed caller -> aihub query body. WorkItem is the
// id or slug; ArtifactPath is set only for an artifact read.
type ProgressQuery struct {
	WorkItem     string `json:"work_item"`
	ArtifactPath string `json:"artifact_path,omitempty"`
}

// ProgressQueryAnswer is aihub's relay of the holder's answer. Snapshot is
// the holder's unmodified protocol.WatchSnapshot JSON (progress) or the
// artifact content (artifact). Local tells the caller that it is itself
// the holder (the caller then renders its own local snapshot).
type ProgressQueryAnswer struct {
	HolderMachine string          `json:"holder_machine"`
	Local         bool            `json:"local,omitempty"`
	Snapshot      json.RawMessage `json:"snapshot,omitempty"`
	Artifact      *ArtifactAnswer `json:"artifact,omitempty"`
}

// ArtifactAnswer is the holder's answer to an artifact query.
type ArtifactAnswer struct {
	WorkItem string `json:"work_item"`
	Slug     string `json:"slug,omitempty"`
	Status   string `json:"status,omitempty"`
	Pointer  bool   `json:"pointer,omitempty"`
	Path     string `json:"path,omitempty"`
	Content  []byte `json:"content,omitempty"`
	TooLarge bool   `json:"too_large,omitempty"`
}

// MachineQuery is one pending query delivered to a holder's inbox.
type MachineQuery struct {
	ID           string `json:"id"`
	Kind         string `json:"kind"` // progress|artifact
	WorkItem     string `json:"work_item"`
	ArtifactPath string `json:"artifact_path,omitempty"`
}

// MachineInbox is the long-poll answer (GET /api/v1/machines/inbox): the
// pending queries (faces=queries) and, with faces=messages, the letters to
// the machine's sessions and ticket butlers not yet reported stored, oldest
// first, and the letters its own agents sent that were given up as
// undelivered and not yet reported told. A letter is answered again until
// its MailReceipt arrives.
type MachineInbox struct {
	Queries     []MachineQuery `json:"queries"`
	Messages    []AgentMail    `json:"messages"`
	Undelivered []AgentMail    `json:"undelivered,omitempty"`
}

// QueryAnswerBody is the holder's signed answer to one query.
type QueryAnswerBody struct {
	HolderMachine string          `json:"holder_machine"`
	Local         bool            `json:"local,omitempty"`
	Snapshot      json.RawMessage `json:"snapshot,omitempty"`
	Artifact      *ArtifactAnswer `json:"artifact,omitempty"`
	Error         *Error          `json:"error,omitempty"`
}

// RekeyRequest is the POST /api/v1/machines/{id}/rekey body.
type RekeyRequest struct {
	PublicKey string `json:"public_key"`
}

// HolderInfo is the core's holder resolution for a work item.
type HolderInfo struct {
	MachineID    string          `json:"machine_id"`
	Status       string          `json:"status"`
	Fresh        bool            `json:"fresh"`
	AgeSeconds   int64           `json:"age_seconds,omitempty"`
	Capability   *CapabilityCard `json:"capability,omitempty"`
	Deregistered bool            `json:"deregistered,omitempty"`
}

// HasCapability reports whether the holder advertised method.
func (h *HolderInfo) HasCapability(method string) bool {
	return h != nil && h.Capability.Has(method)
}
