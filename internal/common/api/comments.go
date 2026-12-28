package api

type Comment struct {
	ID        string `json:"id"`
	Author    string `json:"author"`
	Body      string `json:"body"`
	ReplyTo   string `json:"reply_to,omitempty"`
	CreatedAt string `json:"created_at"`
}

type AddCommentRequest struct {
	Body    string `json:"body"`
	ReplyTo string `json:"reply_to,omitempty"`
}
