package protocol

const (
	DecisionWorkItem = "work_item"
	DecisionTask     = "task"
)

type Decision struct {
	ID         int64  `json:"id"`
	At         string `json:"at"`
	Kind       string `json:"kind"`
	Profile    string `json:"profile,omitempty"`
	WI         string `json:"wi,omitempty"`
	Slug       string `json:"slug,omitempty"`
	TaskID     string `json:"task_id,omitempty"`
	Class      string `json:"class"`
	Source     string `json:"source"`
	Phrase     string `json:"phrase"`
	QuestionID string `json:"question_id,omitempty"`
	Repo       string `json:"repo,omitempty"`
	Text       string `json:"text,omitempty"`
	Attention  bool   `json:"attention"`
	Resolved   bool   `json:"resolved"`
	Dismissed  bool   `json:"dismissed"`
	Replied    bool   `json:"replied"`
	RepliedAt  string `json:"replied_at,omitempty"`
}

func (d Decision) Open() bool { return d.Attention && !d.Resolved && !d.Dismissed }

type DecisionFeed struct {
	Decisions []Decision `json:"decisions"`
	Attention int        `json:"attention"`
}

type DecisionDismiss struct {
	IDs []int64 `json:"ids,omitempty"`
	All bool    `json:"all,omitempty"`
}

type DecisionDismissAnswer struct {
	Dismissed int `json:"dismissed"`
}
