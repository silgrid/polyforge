package api

const MessageTextMaxBytes = 16384

const (
	MessageImagesMax      = 4
	MessageImageMaxBytes  = 2 << 20
	MessageImagesMaxBytes = 4 << 20
)

var MessageImageTypes = []string{"image/png", "image/jpeg", "image/gif", "image/webp"}

const (
	ReasonImageCount   = "IMAGE_COUNT"
	ReasonImageSize    = "IMAGE_SIZE"
	ReasonImageTotal   = "IMAGE_TOTAL"
	ReasonImageType    = "IMAGE_TYPE"
	ReasonImageDeleted = "IMAGE_DELETED"
)

const (
	ConversationKindDirect = "direct"
	ConversationKindGroup  = "group"
	ConversationKindAgent  = "agent"
)

const (
	GroupNameMaxBytes = 128
	GroupMembersMax   = 64
)

type Conversation struct {
	ID          string            `json:"id"`
	Kind        string            `json:"kind"`
	Name        string            `json:"name,omitempty"`
	CreatedBy   string            `json:"created_by,omitempty"`
	Members     []string          `json:"members"`
	MemberNames map[string]string `json:"member_names"`
	CreatedAt   string            `json:"created_at"`
	LastSeq     int64             `json:"last_seq"`
	Unread      int               `json:"unread,omitempty"`
	// SlackOn or SlackOff; absent while the reader has no Slack account bound.
	Slack string `json:"slack,omitempty"`
}

type Message struct {
	ID             string         `json:"id"`
	Seq            int64          `json:"seq"`
	ConversationID string         `json:"conversation_id"`
	SenderID       string         `json:"sender_id"`
	Text           string         `json:"text"`
	AboutWI        string         `json:"about_wi,omitempty"`
	ReplyTo        string         `json:"reply_to,omitempty"`
	CreatedAt      string         `json:"created_at"`
	AIDrafted      bool           `json:"ai_drafted,omitempty"`
	Images         []MessageImage `json:"images,omitempty"`
	FromAgent      string         `json:"from_agent,omitempty"`
	FromAgentName  string         `json:"from_agent_name,omitempty"`
	SenderName     string         `json:"sender_name,omitempty"`
	FromStart      bool           `json:"from_start,omitempty"`
	DeliveredAt    string         `json:"delivered_at,omitempty"`
	UndeliveredAt  string         `json:"undelivered_at,omitempty"`
}

type MessageImage struct {
	ID      string `json:"id"`
	Mime    string `json:"mime"`
	Size    int64  `json:"size"`
	Deleted bool   `json:"deleted,omitempty"`
}

type SendMessageImage struct {
	Mime string `json:"mime"`
	Data []byte `json:"data"`
}

type SendMessage struct {
	To             string             `json:"to,omitempty"`
	ConversationID string             `json:"conversation_id,omitempty"`
	Text           string             `json:"text"`
	AboutWI        string             `json:"about_wi,omitempty"`
	ReplyTo        string             `json:"reply_to,omitempty"`
	AIDrafted      bool               `json:"ai_drafted,omitempty"`
	Images         []SendMessageImage `json:"images,omitempty"`
}

type CreateGroup struct {
	Name    string   `json:"name"`
	Members []string `json:"members"`
}

type AddMembers struct {
	Members []string `json:"members"`
}

type GroupSlack struct {
	On bool `json:"on"`
}

type MessagePage struct {
	Messages []Message `json:"messages"`
	LastSeq  int64     `json:"last_seq"`
	AfterSeq int64     `json:"after_seq,omitempty"`
}

type ConversationsAnswer struct {
	Conversations []Conversation `json:"conversations"`
}

type AckMessage struct {
	ConversationID string `json:"conversation_id"`
	Seq            int64  `json:"seq"`
}
