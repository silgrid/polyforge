package api

const (
	AgentAddress  = "agent:"
	ButlerAddress = "butler:"
)

type AgentRow struct {
	ID           string   `json:"id"`
	Projects     []string `json:"projects"`
	Name         string   `json:"name,omitempty"`
	AutoName     string   `json:"auto_name,omitempty"`
	Public       bool     `json:"public,omitempty"`
	Harness      string   `json:"harness,omitempty"`
	Model        string   `json:"model,omitempty"`
	LastActiveAt string   `json:"last_active_at"`
	StartedAt    string   `json:"started_at,omitempty"`
	Starter      string   `json:"starter,omitempty"`
	Agent        string   `json:"agent,omitempty"`
	Project      string   `json:"project,omitempty"`
}

type AgentsReport struct {
	Agents []AgentRow `json:"agents"`
}

type AgentsReported struct {
	Refused []string `json:"refused"`
}

type AgentEntry struct {
	Address      string   `json:"address"`
	Name         string   `json:"name,omitempty"`
	WorkItem     string   `json:"work_item,omitempty"`
	Public       bool     `json:"public,omitempty"`
	Projects     []string `json:"projects"`
	UserID       string   `json:"user_id"`
	UserName     string   `json:"user_name"`
	MachineID    string   `json:"machine_id"`
	MachineName  string   `json:"machine_name"`
	Harness      string   `json:"harness,omitempty"`
	Model        string   `json:"model,omitempty"`
	LastActiveAt string   `json:"last_active_at"`
	ClosedAt     string   `json:"closed_at,omitempty"`
	State        string   `json:"state,omitempty"`
	StateSince   string   `json:"state_since,omitempty"`
}

type AgentsList struct {
	Agents     []AgentEntry `json:"agents"`
	NextCursor string       `json:"next_cursor,omitempty"`
}

type AgentLetter struct {
	ID        string `json:"id"`
	FromAgent string `json:"from_agent"`
	ToAgent   string `json:"to_agent,omitempty"`
	ToUser    string `json:"to_user,omitempty"`
	ReplyTo   string `json:"reply_to,omitempty"`
	Text      string `json:"text"`
}

type AgentMail struct {
	ID              string `json:"id"`
	Seq             int64  `json:"seq"`
	ConversationID  string `json:"conversation_id"`
	ToAgent         string `json:"to_agent"`
	FromAgent       string `json:"from_agent"`
	FromAgentName   string `json:"from_agent_name,omitempty"`
	SenderID        string `json:"sender_id"`
	SenderName      string `json:"sender_name"`
	FromMachineName string `json:"from_machine_name,omitempty"`
	ReplyTo         string `json:"reply_to,omitempty"`
	FromStart       bool   `json:"from_start,omitempty"`
	Text            string `json:"text"`
	CreatedAt       string `json:"created_at"`
	UndeliveredAt   string `json:"undelivered_at,omitempty"`
}

const (
	MailStored     = "stored"
	MailAgentGone  = "agent_gone"
	MailSenderTold = "sender_told"
)

type MailReceipt struct {
	ID      string `json:"id"`
	Outcome string `json:"outcome"`
	Agent   string `json:"agent"`
}

type MailReceipts struct {
	Receipts []MailReceipt `json:"receipts"`
}

const (
	RoundDone        = "done"
	RoundPending     = "pending"
	RoundUndelivered = "undelivered"
	RoundAnswered    = "answered"
	RoundWaiting     = "waiting"
	RoundWorking     = "working"
)

type AgentParty struct {
	UserID      string `json:"user_id"`
	UserName    string `json:"user_name"`
	Agent       string `json:"agent,omitempty"`
	AgentName   string `json:"agent_name,omitempty"`
	MachineID   string `json:"machine_id,omitempty"`
	MachineName string `json:"machine_name,omitempty"`
	Closed      bool   `json:"closed,omitempty"`
}

type AgentConversation struct {
	ID        string     `json:"id"`
	Title     string     `json:"title"`
	From      AgentParty `json:"from"`
	To        AgentParty `json:"to"`
	State     string     `json:"state"`
	CreatedAt string     `json:"created_at"`
	DoneAt    string     `json:"done_at,omitempty"`
	LastID    string     `json:"last_id"`
	LastSeq   int64      `json:"last_seq"`
	LastAt    string     `json:"last_at"`

	Progress  *LetterProgress `json:"progress,omitempty"`
	ToVisible bool            `json:"-"`
}

// The host of a session that stopped without an answer writes it, once: the prefix, then the letter's own id.
const StoppedLetterPrefix = "msg_stopped-"

type AgentConversationsList struct {
	Conversations []AgentConversation `json:"conversations"`
	NextBefore    int64               `json:"next_before,omitempty"`
	Pending       int                 `json:"pending"`
	Open          int                 `json:"open"`
	Done          int                 `json:"done"`
}

type AgentDone struct {
	Agent string `json:"agent,omitempty"`
}
