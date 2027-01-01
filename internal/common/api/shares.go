package api

const (
	ShareKindAgent      = "agent"
	ShareKindSkill      = "skill"
	ShareKindWorkflow   = "workflow"
	ShareKindAutomation = "automation"
)

const (
	ShareItemMaxRunes    = 64
	ShareNameMaxBytes    = 256
	ShareNoteMaxBytes    = 1024
	ShareVersionMaxBytes = 64
	ShareContentMaxBytes = 1 << 20
)

type SharedItem struct {
	Kind      string `json:"kind"`
	UserID    string `json:"user_id"`
	UserName  string `json:"user_name"`
	Item      string `json:"item"`
	Name      string `json:"name"`
	Note      string `json:"note"`
	Version   string `json:"version"`
	Hash      string `json:"hash"`
	SharedAt  string `json:"shared_at"`
	Mine      bool   `json:"mine"`
	Removable bool   `json:"removable"`
	Content   string `json:"content,omitempty"`
}

type SharedItems struct {
	Items []SharedItem `json:"items"`
}

type ShareRequest struct {
	Name    string `json:"name"`
	Note    string `json:"note"`
	Version string `json:"version"`
	Content string `json:"content"`
}
