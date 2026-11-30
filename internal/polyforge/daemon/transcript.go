package daemon

// transcript.go: the transcript read face (polyforge#287) —
// GET /jobs/{wi}/transcript, `pf watch <wi> --transcript`: one step
// agent's conversation (user and agent messages, tool calls with their
// arguments, tool results) read from the work item's capsule on THIS
// machine, as a paged timeline.
//
// The capsule's spawn journal is the index: one line per dispatch (step,
// round, harness, spawn, start). A selection is one step's round — every
// dispatch of that step carrying that round — or the one dispatch a spawn
// names. Each dispatch's entries come from its transcript:
//
//   - the work item's latest dispatch reads its live harness session
//     file through the shared per-dispatch rule (runtime.LiveTranscript —
//     the same resolution the commit-boundary sync and the summarize lane
//     use), so a running step shows what its harness has written so far;
//     when that file no longer resolves, its capsule copy;
//   - every other dispatch reads its capsule copy (session/), the file
//     the journal line names — never the path verbatim (the journal is
//     agent-writable): that file name inside the capsule's real session/
//     directory, and never a symlink.
//
// Conversations that span dispatches are split by time: a resumed
// dispatch's entries start at its own start (less resumeSlack, so a
// skewed start stamp never drops its first record), and a dispatch whose
// file a later dispatch resumes ends where that one starts. Nothing here
// writes, takes the job-table lock across I/O, or talks to aihub beyond
// the one work-item read that names a capsule the daemon holds no job of.
//
// Reach: a step process is refused DAEMON-403 (like the artifact face);
// any other local peer, a task agent included, may read.

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/harness"
	"github.com/silgrid/polyforge/internal/common/protocol"
	"github.com/silgrid/polyforge/internal/polyforge/sessionjsonl"
)

// The transcript face's bounds beyond the page size (protocol's).
const (
	// transcriptPageBytes bounds one page's text and input bytes (the
	// artifact face's 4 MiB): a page that would pass it ends early, at
	// least one entry long, with more set.
	transcriptPageBytes = 4 << 20
	// resumeSlack widens a resumed dispatch's start backwards: its start
	// stamp is derived from the kernel's boot time (second-granular), and
	// a record dropped at the seam would be lost to both dispatches. The
	// predecessor's process is collected before the resume starts, so the
	// slack can only move the predecessor's last two seconds onto the
	// resume — never drop a record.
	resumeSlack = 2 * time.Second
)

// transcriptQuery is the parsed request: step/round or spawn (0 = not
// given), the page cursor and size, and the field cut.
type transcriptQuery struct {
	step            string
	round, spawn    int64
	after           int64
	limit, maxChars int
}

func parseTranscriptQuery(v url.Values) (transcriptQuery, error) {
	q := transcriptQuery{step: v.Get("step"), limit: protocol.TranscriptDefaultLimit, maxChars: protocol.TranscriptDefaultMaxChars}
	num := func(key string, min, max int64, dst *int64) error {
		s := v.Get(key)
		if s == "" {
			return nil
		}
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil || n < min || n > max {
			return fmt.Errorf("%s=%q: want an integer in [%d, %d]", key, s, min, max)
		}
		*dst = n
		return nil
	}
	var limit, maxChars int64 = int64(q.limit), int64(q.maxChars)
	for _, f := range []struct {
		key      string
		min, max int64
		dst      *int64
	}{
		{"round", 1, 1 << 31, &q.round},
		{"spawn", 1, 1 << 31, &q.spawn},
		{"after", 0, 1 << 62, &q.after},
		{"limit", 1, protocol.TranscriptMaxLimit, &limit},
		{"max_chars", 1, protocol.TranscriptMaxMaxChars, &maxChars},
	} {
		if err := num(f.key, f.min, f.max, f.dst); err != nil {
			return q, err
		}
	}
	q.limit, q.maxChars = int(limit), int(maxChars)
	if q.spawn > 0 && (q.step != "" || q.round > 0) {
		return q, errors.New("spawn selects one dispatch; step and round select a step's round — not both")
	}
	return q, nil
}

// transcriptRoute serves GET /jobs/{wi}/transcript.
func (d *Daemon) transcriptRoute(w http.ResponseWriter, r *http.Request) {
	if reason := d.stepOriginRefusal(r); reason != "" {
		writeErr(w, api.ErrDaemonForbidden, reason)
		return
	}
	q, err := parseTranscriptQuery(r.URL.Query())
	if err != nil {
		writeErr(w, api.ErrDaemonBadInput, "transcript: "+err.Error())
		return
	}
	wi := r.PathValue("wi")
	canonical, item := d.resolveWI(wi)
	if canonical == "" {
		canonical = wi
	}
	dir, slug, running, err := d.transcriptCapsule(canonical, item)
	if err != nil {
		writeErrOf(w, err)
		return
	}
	var live func([]capsule.SpawnJournalEntry) string
	if d.locateTranscript != nil {
		live = func(entries []capsule.SpawnJournalEntry) string { return d.locateTranscript(dir, entries) }
	}
	ans, err := readTranscript(dir, live, running, q)
	if err != nil {
		writeErrOf(w, err)
		return
	}
	ans.WorkItem, ans.Slug = canonical, slug
	writeJSON(w, http.StatusOK, ans)
}

// transcriptCapsule names the work item's capsule on this machine: a held
// job's own, else the one its hub record names under the project's
// mapped workspace (capsules/<project>-<seq>, its capsule.json naming the
// work item). running reports whether the job's current dispatch is live
// (the summarize lane's gate: a running job with a live driver, the
// current step in progress, the dispatch's process alive).
func (d *Daemon) transcriptCapsule(wi string, item *api.WorkItem) (dir, slug string, running func(capsule.SpawnJournalEntry) bool, err error) {
	if d.rt != nil {
		if ji, ok := d.rt.Info(wi); ok && ji.CapsuleDir != "" {
			running = func(last capsule.SpawnJournalEntry) bool { return stepDispatchLive(ji) && pidAlive(last.PID) }
			return ji.CapsuleDir, ji.Slug, running, nil
		}
	}
	if item == nil {
		return "", "", nil, &api.Error{Code: api.ErrCoreNotFound, Detail: fmt.Sprintf("work item %s is unknown or unreadable at aihub, and this machine holds no job of it", wi)}
	}
	ws, werr := d.plan().WorkspaceFor(item.ProjectName)
	if werr != nil {
		return "", "", nil, &api.Error{Code: api.ErrCoreNotFound, Detail: fmt.Sprintf("work item %s: project %q is not mapped on this machine", wi, item.ProjectName)}
	}
	dir = filepath.Join(ws, "capsules", api.PathName(item.Slug, wi))
	if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
		return "", "", nil, &api.Error{Code: api.ErrCoreNotFound, Detail: fmt.Sprintf("work item %s has no capsule on this machine (it did not run here, or its capsule was removed)", wi)}
	}
	if id, ok := capsuleWorkItem(dir); ok && id != wi {
		return "", "", nil, &api.Error{Code: api.ErrCoreNotFound, Detail: fmt.Sprintf("the capsule %s belongs to work item %s, not %s", dir, id, wi)}
	}
	return dir, item.Slug, func(capsule.SpawnJournalEntry) bool { return false }, nil
}

// capsuleWorkItem answers the work item id capsule.json names.
func capsuleWorkItem(dir string) (string, bool) {
	var id capsule.Identity
	raw, err := os.ReadFile(filepath.Join(dir, capsule.CapsuleJSON))
	if err != nil || json.Unmarshal(raw, &id) != nil || id.WorkItemID == "" {
		return "", false
	}
	return id.WorkItemID, true
}

// readTranscript reads the selection q names from the capsule at dir.
// live resolves the latest dispatch's live transcript ("" = none; nil =
// no locator), running whether that dispatch is live now.
func readTranscript(dir string, live func([]capsule.SpawnJournalEntry) string, running func(capsule.SpawnJournalEntry) bool, q transcriptQuery) (protocol.TranscriptAnswer, error) {
	ans := protocol.TranscriptAnswer{
		Dispatches: []protocol.TranscriptDispatch{},
		Entries:    []protocol.TranscriptEntry{},
		Selection:  protocol.TranscriptSelection{Spawns: []int64{}},
		After:      q.after,
		NextAfter:  q.after,
	}
	entries, err := capsule.ReadSpawnJournal(dir)
	if err != nil {
		return ans, fmt.Errorf("transcript: the capsule spawn journal is unreadable: %w", err)
	}
	if len(entries) == 0 {
		return ans, nil
	}
	latest := len(entries) - 1
	// each dispatch's source: its capsule copy, the latest one's live file
	copies := make([]string, len(entries))
	sources := make([]string, len(entries))
	for i, e := range entries {
		copies[i] = capsuleTranscript(dir, e)
		sources[i] = copies[i]
		if i == latest && live != nil {
			if p := live(entries); p != "" {
				sources[i] = p
			}
		}
		disp := protocol.TranscriptDispatch{
			Spawn: int64(e.SpawnN), Step: e.StepID, Round: e.Round, Harness: harness.Of(e.Harness),
			Resume: e.Resume, StartedAt: e.StartedAt,
		}
		if fi, err := os.Stat(sources[i]); sources[i] == "" || err != nil || !fi.Mode().IsRegular() {
			disp.Missing = true
		}
		ans.Dispatches = append(ans.Dispatches, disp)
	}
	if running != nil && running(entries[latest]) {
		ans.Dispatches[latest].Running = true
	}
	var picked []int
	ans.Selection, picked = selectDispatches(entries, q)
	var seq int64
	budget, full := transcriptPageBytes, false
	for _, i := range picked {
		if ans.Dispatches[i].Missing {
			continue
		}
		from, until := dispatchWindow(entries, copies, i)
		// a read failure keeps what was read before it: the entries
		// counted stay stable for the next read
		es, _ := sessionjsonl.Timeline(sources[i], harness.Of(entries[i].Harness), from, until, q.maxChars)
		for _, e := range es {
			seq++
			if seq <= q.after || full {
				continue
			}
			size := len(e.Text) + len(e.Input)
			if len(ans.Entries) >= q.limit || (len(ans.Entries) > 0 && size > budget) {
				full = true // the page ends here; later entries are counted only
				continue
			}
			budget -= size
			e.Seq, e.Spawn = seq, int64(entries[i].SpawnN)
			ans.Entries = append(ans.Entries, e)
			ans.NextAfter = seq
		}
	}
	ans.Total = seq
	ans.More = ans.NextAfter < seq
	return ans, nil
}

// selectDispatches resolves the selection: the one dispatch spawn names,
// or every dispatch of step (default: the latest dispatch's) carrying
// round (default: that step's highest), in journal order.
func selectDispatches(entries []capsule.SpawnJournalEntry, q transcriptQuery) (protocol.TranscriptSelection, []int) {
	sel := protocol.TranscriptSelection{Spawns: []int64{}}
	var picked []int
	if q.spawn > 0 {
		sel.Spawn = q.spawn
		for i, e := range entries {
			if int64(e.SpawnN) == q.spawn {
				sel.Step, sel.Round = e.StepID, e.Round
				picked = []int{i}
			}
		}
	} else {
		sel.Step, sel.Round = q.step, q.round
		if sel.Step == "" {
			sel.Step = entries[len(entries)-1].StepID
		}
		if sel.Round == 0 {
			for _, e := range entries {
				if e.StepID == sel.Step && e.Round > sel.Round {
					sel.Round = e.Round
				}
			}
		}
		for i, e := range entries {
			if e.StepID == sel.Step && e.Round == sel.Round {
				picked = append(picked, i)
			}
		}
	}
	for _, i := range picked {
		sel.Spawns = append(sel.Spawns, int64(entries[i].SpawnN))
	}
	return sel, picked
}

// dispatchWindow answers the time window of dispatch i's records in its
// transcript: a resumed dispatch starts at its own start (less
// resumeSlack; its file holds the conversation before it too), a fresh
// one at its file's beginning; it ends where the next dispatch writing
// the same capsule file (a resume of it) starts, else open.
func dispatchWindow(entries []capsule.SpawnJournalEntry, copies []string, i int) (from, until time.Time) {
	if entries[i].Resume {
		from = dispatchStart(entries[i])
	}
	if copies[i] == "" {
		return from, until
	}
	for j := i + 1; j < len(entries); j++ {
		if copies[j] == copies[i] {
			return from, dispatchStart(entries[j])
		}
	}
	return from, until
}

// dispatchStart is a dispatch's start less resumeSlack: the earlier of its
// process start stamp and its journal stamp (zero when neither parses).
func dispatchStart(e capsule.SpawnJournalEntry) time.Time {
	var start time.Time
	for _, s := range []string{e.StartedAt, e.At} {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil && (start.IsZero() || t.Before(start)) {
			start = t
		}
	}
	if start.IsZero() {
		return start
	}
	return start.Add(-resumeSlack)
}

// capsuleTranscript answers a dispatch's capsule copy: the file its
// journal line names, taken by its base name inside the capsule's own
// session/ directory (itself no symlink), and not when it exists as a
// symlink or anything else but a regular file — the line is
// agent-writable, so its path is never followed verbatim. A resumed pi
// dispatch names its predecessor's file. "" = no copy.
func capsuleTranscript(dir string, e capsule.SpawnJournalEntry) string {
	if e.Transcript == "" {
		return ""
	}
	base := filepath.Base(e.Transcript)
	if base == "." || base == ".." || base == string(filepath.Separator) {
		return ""
	}
	sess := filepath.Join(dir, capsule.DirSession)
	if fi, err := os.Lstat(sess); err != nil || !fi.IsDir() {
		return ""
	}
	path := filepath.Join(sess, base)
	if fi, err := os.Lstat(path); err == nil && !fi.Mode().IsRegular() {
		return ""
	}
	return path
}
