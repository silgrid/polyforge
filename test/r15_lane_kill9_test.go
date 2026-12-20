package test

import (
	"fmt"
	"github.com/silgrid/polyforge/conformance/go/oracle/crashpoint"
	"os"
	"path/filepath"
	"testing"
)

func TestKill9LaneSaveBetweenVersionAndDirectoryConverges(t *testing.T) {
	inst := newV1Install(t)
	h := newLaneHost(t, inst, crashpoint.EnvVar+"=lane.version-appended")
	q := laneQuery(h.d.workspace)
	opened := lanePost(t, h, "/api/lanes/copies?"+q, map[string]any{"kind": "new", "name": "crash-lane", "summary": "crash"})
	id, hash := fmt.Sprint(opened["id"]), fmt.Sprint(opened["hash"])
	if opened["id"] == nil || opened["hash"] == nil {
		t.Fatalf("open copy answered %v", opened)
	}
	hash = fmt.Sprint(laneWrite(t, h, q, id, "LANE.md", laneCopyMd("crash-lane"), hash)["hash"])
	laneWrite(t, h, q, id, "do.md", "do crash-lane", hash)
	laneSaveUntilCrash(t, h, q, id)
	local := filepath.Join(h.d.workspace, ".polyforge", "workflows")
	if versions, _ := laneEntry(t, local, "crash-lane")["versions"].([]any); len(versions) != 1 {
		t.Fatalf("crash left %d versions, want 1", len(versions))
	}
	if _, err := os.Stat(filepath.Join(local, "crash-lane")); !os.IsNotExist(err) {
		t.Fatalf("published directory exists early: %v", err)
	}
	if meta := laneJSON(t, filepath.Join(local, "_drafts", id+".json")); meta["lastSavedName"] != nil {
		t.Fatalf("copy metadata refreshed before directory moved: %v", meta)
	}
	laneRestart(t, h, "lane-save-recovered.log")
	code, listed := h.call(t, "GET", "/api/lanes?"+q, nil)
	if row := laneRow(listed, "crash-lane"); code != 200 || row == nil || row["pending"] != true || row["versionLabel"] != "待完成保存" {
		t.Fatalf("pending save row missing after restart: HTTP %d %v", code, listed)
	}
	saved := lanePost(t, h, "/api/lanes/copies/"+id+"/save?"+q, map[string]any{})
	if versions, _ := laneEntry(t, local, "crash-lane")["versions"].([]any); len(versions) != 1 {
		t.Fatalf("retry duplicated version: %d", len(versions))
	}
	if raw, err := os.ReadFile(filepath.Join(local, "crash-lane", "LANE.md")); err != nil || len(raw) == 0 {
		t.Fatalf("retry published no directory: %v", err)
	}
	meta := laneJSON(t, filepath.Join(local, "_drafts", id+".json"))
	if meta["lastSavedName"] != "crash-lane" || meta["baseHash"] != saved["hash"] {
		t.Fatalf("retry metadata wrong: %v", meta)
	}
	code, listed = h.call(t, "GET", "/api/lanes?"+q, nil)
	if code != 200 || !laneListed(listed, "crash-lane") {
		t.Fatalf("saved lane missing from list: HTTP %d %v", code, listed)
	}
}
func TestKill9LaneRenameBetweenNewAndOldDirectoryConverges(t *testing.T) {
	inst := newV1Install(t)
	h := newLaneHost(t, inst, crashpoint.EnvVar+"=lane.rename-published")
	q := laneQuery(h.d.workspace)
	opened := lanePost(t, h, "/api/lanes/copies?"+q, map[string]any{"kind": "new", "name": "old-lane", "summary": "rename"})
	id, hash := fmt.Sprint(opened["id"]), fmt.Sprint(opened["hash"])
	hash = fmt.Sprint(laneWrite(t, h, q, id, "LANE.md", laneCopyMd("old-lane"), hash)["hash"])
	laneWrite(t, h, q, id, "do.md", "do old-lane", hash)
	lanePost(t, h, "/api/lanes/copies/"+id+"/save?"+q, map[string]any{})
	local := filepath.Join(h.d.workspace, ".polyforge", "workflows")
	if _, err := os.Stat(filepath.Join(local, "old-lane", "LANE.md")); err != nil {
		t.Fatalf("initial save did not publish old-lane: %v", err)
	}
	code, copy := h.call(t, "GET", "/api/lanes/copies/"+id+"?"+q, nil)
	if code != 200 {
		t.Fatalf("read copy: HTTP %d %v", code, copy)
	}
	renamed := laneWrite(t, h, q, id, "LANE.md", laneCopyMd("new-lane"), fmt.Sprint(copy["hash"]))
	laneSaveUntilCrash(t, h, q, id)
	for _, name := range []string{"old-lane", "new-lane"} {
		if _, err := os.Stat(filepath.Join(local, name, "LANE.md")); err != nil {
			t.Fatalf("crash did not leave both directories (%s): %v", name, err)
		}
	}
	if versions, _ := laneEntry(t, local, "new-lane")["versions"].([]any); len(versions) != 2 {
		t.Fatalf("rename published %d versions, want 2", len(versions))
	}
	if lanes, _ := laneJSON(t, filepath.Join(local, "_installed", "lanes.json"))["lanes"].(map[string]any); lanes["old-lane"] != nil {
		t.Fatalf("lanes.json still holds old-lane: %v", lanes)
	}
	if meta := laneJSON(t, filepath.Join(local, "_drafts", id+".json")); meta["lastSavedName"] != "old-lane" {
		t.Fatalf("metadata moved before old directory removed: %v", meta)
	}
	laneRestart(t, h, "lane-rename-recovered.log")
	saved := lanePost(t, h, "/api/lanes/copies/"+id+"/save?"+q, map[string]any{})
	if _, err := os.Stat(filepath.Join(local, "old-lane")); !os.IsNotExist(err) {
		t.Fatalf("old directory remains after rerun: %v", err)
	}
	if _, err := os.Stat(filepath.Join(local, "new-lane", "LANE.md")); err != nil {
		t.Fatalf("renamed directory missing after rerun: %v", err)
	}
	if versions, _ := laneEntry(t, local, "new-lane")["versions"].([]any); len(versions) != 2 {
		t.Fatalf("retry rename duplicated version: %d", len(versions))
	}
	meta := laneJSON(t, filepath.Join(local, "_drafts", id+".json"))
	if meta["lastSavedName"] != "new-lane" || meta["baseHash"] != saved["hash"] || saved["hash"] != renamed["hash"] {
		t.Fatalf("rerun metadata or hash wrong: %v (saved %v, renamed %v)", meta, saved["hash"], renamed["hash"])
	}
	code, listed := h.call(t, "GET", "/api/lanes?"+q, nil)
	if code != 200 || !laneListed(listed, "new-lane") || laneListed(listed, "old-lane") {
		t.Fatalf("lane list after rename retry wrong: HTTP %d %v", code, listed)
	}
}
