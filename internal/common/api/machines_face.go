package api

import "encoding/json"

const MachineFaceVersion = 3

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
	Kind         string `json:"kind"`
	WorkItem     string `json:"work_item"`
	ArtifactPath string `json:"artifact_path,omitempty"`
	QuestionID   string `json:"question_id,omitempty"`
	Answer       string `json:"answer,omitempty"`
}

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
