package test

import (
	"fmt"
	"net/http"
	"slices"
	"testing"
)

func TestRecallBrowseMatchesAPIFirstPage(t *testing.T) {
	inst := newV1Install(t)
	ids := w123Seed(t, inst, 25)
	// Move a few memories so updated order differs from insertion order:
	// two old rows become the newest, one new row the oldest.
	db := w103DB(t, inst)
	for i, id := range []string{ids[0], ids[3]} {
		w103Exec(t, db, `UPDATE memories SET updated_at=?1 WHERE id=?2`, fmt.Sprintf("2099-01-0%dT00:00:00Z", i+1), id)
	}
	w103Exec(t, db, `UPDATE memories SET updated_at=?1 WHERE id=?2`, "2000-01-01T00:00:00Z", ids[24])

	cli := w123IDs(w123Browse(t, inst, w123Cfg(t)))
	code, page, raw := w103Browse(t, inst, inst.adminKey, "project="+v1Project+"&limit=20")
	if code != http.StatusOK {
		t.Fatalf("api first page = %d: %s", code, raw)
	}
	api := make([]string, 0, len(page.Items))
	for _, it := range page.Items {
		api = append(api, it.ID)
	}
	if len(cli) != 20 {
		t.Fatalf("CLI first page = %d rows, want 20", len(cli))
	}
	if !slices.Equal(cli, api) {
		t.Fatalf("CLI first page ids/order differ from the api's:\n cli     %v\n api %v", cli, api)
	}
	if cli[0] != ids[3] || cli[1] != ids[0] || slices.Contains(cli, ids[24]) {
		t.Fatalf("first page does not follow the moved updated_at order: %v", cli)
	}
}
