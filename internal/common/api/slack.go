package api

// The values of Conversation.Slack.
const (
	SlackOn  = "on"
	SlackOff = "off"
)

// MachineQueryAnswer is the MachineQuery kind that carries the owner's Answer to QuestionID.
const MachineQueryAnswer = "answer"

type SlackTokens struct {
	BotToken string `json:"bot_token"`
	AppToken string `json:"app_token"`
}

// SlackStatus is what a user sees of their AIHub's Slack; Reason is why it is not online, in the reader's words.
type SlackStatus struct {
	Connected bool   `json:"connected"`
	Workspace string `json:"workspace,omitempty"`
	Online    bool   `json:"online"`
	Reason    string `json:"reason,omitempty"`
	Bound     bool   `json:"bound"`
}

type SlackCode struct {
	Code string `json:"code"`
}

// MachineQuestion is one letter to the machine's owner that a stopped work item waits on.
type MachineQuestion struct {
	ID       string   `json:"id"`
	WorkItem string   `json:"work_item"`
	Text     string   `json:"text"`
	Options  []string `json:"options,omitempty"`
}
