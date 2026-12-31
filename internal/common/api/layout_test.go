package api

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

type layoutField struct {
	Name      string `json:"name"`
	Go        string `json:"go"`
	Type      string `json:"type"`
	OmitEmpty bool   `json:"omitempty"`
}

var layoutChecked = []any{
	WorkItem{}, SessionClaimRequest{}, Project{}, ProjectPatchRequest{}, ProjectSettingsRequest{}, Me{},
	LanePin{},
	WorkItemSummary{}, ContentFacts{}, ResumeParkedRequest{}, TransitionRequest{}, WrapRequest{},
	Alert{}, AlertsList{}, AlertOpen{}, AlertClear{}, AlertChange{}, AlertSettings{},
	RunNote{}, RunNoteTicket{}, RunNotesList{}, RunNoteAdd{}, RunNoteMark{},
	Followup{}, FollowupSource{}, FollowupAdd{}, FollowupAddResult{}, FollowupsList{}, FollowupClaim{}, FollowupDismiss{},
	KnownRedWaive{},
	RunSummaryWrite{}, RunSummaryRecord{},
	ForceEndSessionRequest{}, HolderOffline{},
	Message{}, MessageImage{}, SendMessage{}, SendMessageImage{}, MachineInbox{},
	Conversation{}, MachineHeartbeat{}, MachineLive{}, AgentState{}, LetterProgress{}, MachineQuery{}, MachineQuestion{}, SlackTokens{}, SlackStatus{}, SlackCode{}, GroupSlack{},
	ThreadComment{}, ThreadCommentRequest{},
	JiraIssue{}, JiraApp{}, JiraStatus{}, JiraLink{}, JiraProject{}, JiraProjects{}, JiraOption{}, JiraOptions{}, ProjectJira{},
	AgentRow{}, AgentsReport{}, AgentsReported{}, AgentEntry{}, AgentsList{}, AgentLetter{}, AgentMail{},
	MailReceipt{}, MailReceipts{}, AgentParty{}, AgentConversation{}, AgentConversationsList{}, AgentDone{},
	DashboardWorkItem{}, DashboardWorkItems{}, DashboardPerson{}, DashboardNode{}, DashboardStart{}, DashboardLetter{}, DashboardLinks{},
	SharedItem{}, SharedItems{}, ShareRequest{},
}

func TestGoLayoutMatchesTheStructs(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "conformance", "tables", "go-layout.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Types map[string]struct {
			Title  string        `json:"title"`
			Fields []layoutField `json:"fields"`
		} `json:"types"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for _, v := range layoutChecked {
		rt := reflect.TypeOf(v)
		key := "api/" + rt.Name() + ".schema.json"
		want, ok := doc.Types[key]
		if !ok {
			t.Errorf("%s: no entry in go-layout.json", key)
			continue
		}
		if title := rt.PkgPath() + "." + rt.Name(); want.Title != title {
			t.Errorf("%s: layout title %q, want %q", key, want.Title, title)
		}
		var got []layoutField
		for i := 0; i < rt.NumField(); i++ {
			f := rt.Field(i)
			tag := f.Tag.Get("json")
			if tag == "-" || !f.IsExported() {
				continue
			}
			name, opts, _ := strings.Cut(tag, ",")
			got = append(got, layoutField{Name: name, Go: f.Name, Type: f.Type.String(),
				OmitEmpty: strings.Contains(","+opts+",", ",omitempty,")})
		}
		if !reflect.DeepEqual(got, want.Fields) {
			t.Errorf("%s: the struct's wire fields\n  %+v\ndiffer from go-layout.json's\n  %+v", key, got, want.Fields)
		}
	}
}
