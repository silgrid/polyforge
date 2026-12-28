package api

import "encoding/json"

// Machines register an Ed25519 identity through the heartbeat and exchange signed
// progress and artifact queries and their agents' mail through aihub.

// MachineFaceVersion is advertised in the heartbeat and answered in its result; a
// daemon whose answer lacks it turns the cross-machine face off.
// 1: the query relay. 2: the agent directory and agent mail, and in the chat
// ai_drafted and the removal of a member. 3: images in a chat message.
const MachineFaceVersion = 3

// Every user has at most one interactive machine; every other one is a runner, which still answers queries.
const (
	MachineRoleInteractive = "interactive"
	MachineRoleRunner      = "runner"
)

const (
	MethodProgressQuery = "progress.query"
	MethodArtifactRead  = "artifact.read"
)

type CapabilityCard struct {
	Methods []string `json:"methods"`
	Version int      `json:"version"`
}

// FullCapability is the card a current daemon sends.
func FullCapability() CapabilityCard {
	return CapabilityCard{
		Methods: []string{MethodProgressQuery, MethodArtifactRead},
		Version: MachineFaceVersion,
	}
}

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

// ProgressQuery: WorkItem is an id or slug; ArtifactPath is set only for an artifact read.
type ProgressQuery struct {
	WorkItem     string `json:"work_item"`
	ArtifactPath string `json:"artifact_path,omitempty"`
}

type ArtifactAnswer struct {
	WorkItem string `json:"work_item"`
	Slug     string `json:"slug,omitempty"`
	Status   string `json:"status,omitempty"`
	Pointer  bool   `json:"pointer,omitempty"`
	Path     string `json:"path,omitempty"`
	Content  []byte `json:"content,omitempty"`
	TooLarge bool   `json:"too_large,omitempty"`
}

type MachineQuery struct {
	ID           string `json:"id"`
	Kind         string `json:"kind"` // progress|artifact
	WorkItem     string `json:"work_item"`
	ArtifactPath string `json:"artifact_path,omitempty"`
}

// MachineInbox is the long-poll answer: the pending queries (faces=queries) and,
// with faces=messages, oldest first, the letters to this machine's agents not yet
// reported stored and its agents' own undelivered ones not yet reported told. A
// letter is answered again until its MailReceipt arrives.
type MachineInbox struct {
	Queries     []MachineQuery `json:"queries"`
	Messages    []AgentMail    `json:"messages"`
	Undelivered []AgentMail    `json:"undelivered,omitempty"`
}

type QueryAnswerBody struct {
	HolderMachine string          `json:"holder_machine"`
	Local         bool            `json:"local,omitempty"`
	Snapshot      json.RawMessage `json:"snapshot,omitempty"`
	Artifact      *ArtifactAnswer `json:"artifact,omitempty"`
	Error         *Error          `json:"error,omitempty"`
}

type RekeyRequest struct {
	PublicKey string `json:"public_key"`
}

type HolderInfo struct {
	MachineID    string          `json:"machine_id"`
	Status       string          `json:"status"`
	Fresh        bool            `json:"fresh"`
	AgeSeconds   int64           `json:"age_seconds,omitempty"`
	Capability   *CapabilityCard `json:"capability,omitempty"`
	Deregistered bool            `json:"deregistered,omitempty"`
}

func (h *HolderInfo) HasCapability(method string) bool {
	return h != nil && h.Capability.Has(method)
}
