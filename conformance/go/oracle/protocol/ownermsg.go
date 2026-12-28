package protocol

type OwnerMessageAck struct {
	Status      string `json:"status"`
	At          string `json:"at"`
	Kind        string `json:"kind"`
	AskAt       string `json:"ask_at,omitempty"`
	Step        string `json:"step"`
	SpawnN      int64  `json:"spawn_n"`
	Delivered   bool   `json:"delivered"`
	Disposition string `json:"disposition,omitempty"`
	Note        string `json:"note,omitempty"`
	Park        string `json:"park,omitempty"`
	Wake        string `json:"wake,omitempty"`
}
