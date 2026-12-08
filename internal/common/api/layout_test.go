package api

// layout_test.go (polyforge#286 dev.31 REG-HUB): the Go side of
// conformance/tables/go-layout.json. The layout and the schema files are
// hand-maintained since their Go writer went with the Go pf (dev.29), and
// packages/pf-core/scripts/gen-contract.ts generates the TS contract from
// them; this test holds the Go structs listed below to their layout
// entries — the JSON name, the Go field, the Go type and omitempty, in
// encoding/json's field order — so a wire field added to a struct without
// its layout (or the reverse) is red here before the TS contract drifts.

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

// layoutChecked names the api structs this test holds to the layout (a
// type the layout adds later joins the list with its own change).
var layoutChecked = []any{
	WorkItem{}, SessionClaimRequest{}, Project{}, ProjectPatchRequest{}, Me{},
	LanePin{}, WorkflowFile{}, WorkflowVersion{}, Workflow{}, WorkflowCatalog{},
	WorkflowPublishRequest{}, WorkflowInstall{}, WorkflowInstallsList{},
	WorkflowInstallRequest{}, WorkflowInstallResult{}, LaneRepinRequest{},
	MarketState{}, MarketWorkflow{}, MarketCatalog{},
	WorkItemSummary{}, ResumeParkedRequest{}, TransitionRequest{}, WrapRequest{},
	Alert{}, AlertsList{}, AlertOpen{}, AlertClear{}, AlertChange{}, AlertSettings{},
	RunNote{}, RunNoteTicket{}, RunNotesList{}, RunNoteAdd{}, RunNoteMark{}, RunNoteResolve{}, RunNoteDisagree{},
	Followup{}, FollowupSource{}, FollowupAdd{}, FollowupAddResult{}, FollowupsList{}, FollowupClaim{}, FollowupDismiss{},
	KnownRedWaive{},
	RunSummaryWrite{}, RunSummaryRecord{},
	ForceEndSessionRequest{}, HolderOffline{},
	FeedbackItem{}, FeedbackScreenshot{}, FeedbackSubmit{}, FeedbackAccepted{}, FeedbackStatus{}, FeedbackStatusList{},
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
