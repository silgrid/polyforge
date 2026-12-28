package server

// The fleet's live table is in memory only: an AIHub restart starts it empty and the
// next heartbeats refill it within 60 s.

import (
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// liveStaleAfter is two heartbeat periods.
const liveStaleAfter = 2 * time.Minute

// maxLiveBytes bounds one machine's kept summary (about 0.5 KiB a job).
const maxLiveBytes = 256 << 10

// liveEntry is never changed once kept (put replaces it whole), so a snapshot may
// share it.
type liveEntry struct {
	operator   string
	receivedAt time.Time
	asOf       time.Time
	live       api.MachineLive
}

// liveTable's mutex is never held across I/O; the heartbeat writes the table after
// its store transaction committed.
type liveTable struct {
	mu      sync.Mutex
	now     func() time.Time
	entries map[string]liveEntry
}

func newLiveTable() *liveTable {
	return &liveTable{now: time.Now, entries: map[string]liveEntry{}}
}

// prune is called with mu held.
func (t *liveTable) prune(now time.Time, dropAfter time.Duration) {
	for id, e := range t.entries {
		if now.Sub(e.receivedAt) > dropAfter {
			delete(t.entries, id)
		}
	}
}

// put drops a summary older than the kept one: two beats can cross in flight.
func (t *liveTable) put(machine, operator string, asOf time.Time, live api.MachineLive, dropAfter time.Duration) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	t.prune(now, dropAfter)
	if old, ok := t.entries[machine]; ok && asOf.Before(old.asOf) {
		return
	}
	t.entries[machine] = liveEntry{operator: operator, receivedAt: now, asOf: asOf, live: live}
}

func (t *liveTable) snapshot(dropAfter time.Duration) (map[string]liveEntry, time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	t.prune(now, dropAfter)
	out := make(map[string]liveEntry, len(t.entries))
	for id, e := range t.entries {
		out[id] = e
	}
	return out, now
}

// checkLive refuses the whole beat for an as_of the table cannot order or a summary
// over maxLiveBytes. An unknown state or drain value passes through, so a newer
// station's summary never costs it its heartbeat.
func checkLive(live *api.MachineLive) (time.Time, error) {
	asOf, err := time.Parse(time.RFC3339, live.AsOf)
	if err != nil {
		return time.Time{}, core.Fail(api.ErrCoreBadInput, "", "live.as_of %q is not an RFC 3339 time", live.AsOf)
	}
	raw, err := json.Marshal(live)
	if err != nil {
		return time.Time{}, err
	}
	if len(raw) > maxLiveBytes {
		return time.Time{}, core.Fail(api.ErrCoreTooLarge, "", "live summary is %d bytes, over the %d-byte bound", len(raw), maxLiveBytes)
	}
	return asOf, nil
}

// hFleetLive lists a job only when its work item is on this AIHub and in the
// caller's readable projects. The admin view (a global admin's unscoped key) lists
// every kept machine with its operator, slots and drain, or with a project or mine
// filter only those with a matching job; any other caller sees only machines running
// a job it may see, and of each nothing but its id and the summary's age.
func (s *Server) hFleetLive(w http.ResponseWriter, r *http.Request, idn *identity) error {
	q := r.URL.Query()
	mine, project, machine := q.Get("mine"), q.Get("project"), q.Get("machine")
	if err := core.CheckMine(mine); err != nil {
		return err
	}
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
	adminView := idn.Role == "admin" && idn.KeyScope == nil
	dropAfter := s.machinesStaleAfter()
	entries, now := s.live.snapshot(dropAfter)

	ids := make([]string, 0, len(entries))
	var wis []string
	for id, e := range entries {
		if machine != "" && id != machine {
			continue
		}
		ids = append(ids, id)
		for _, j := range e.live.Jobs {
			wis = append(wis, j.WI)
		}
	}
	sort.Strings(ids)
	owners, err := s.WIs.Owners(wis)
	if err != nil {
		return err
	}
	canRead := map[string]bool{}
	for _, p := range readable {
		canRead[p] = true
	}
	jobFilter := project != "" || mine != ""

	out := api.FleetLive{
		AsOf:              now.UTC().Format(time.RFC3339Nano),
		Mine:              mine,
		StaleAfterSeconds: int64(liveStaleAfter / time.Second),
		DropAfterSeconds:  int64(dropAfter / time.Second),
		AdminView:         adminView,
		Machines:          []api.FleetLiveMachine{},
	}
	for _, id := range ids {
		e := entries[id]
		jobs := []api.FleetLiveJob{}
		for _, j := range e.live.Jobs {
			o, ok := owners[j.WI]
			if !ok || (readable != nil && !canRead[o.ProjectID]) {
				continue
			}
			if project != "" && project != o.ProjectName && project != o.ProjectID {
				continue
			}
			if !mineMatches(mine, idn.UserID, o, e.operator) {
				continue
			}
			jobs = append(jobs, api.FleetLiveJob{MachineLiveJob: j, Project: o.ProjectName,
				Slug: o.ProjectName + "#" + strconv.FormatInt(o.Seq, 10)})
		}
		if len(jobs) == 0 && (!adminView || jobFilter) {
			continue
		}
		age := now.Sub(e.receivedAt)
		m := api.FleetLiveMachine{
			MachineID:  id,
			ReceivedAt: e.receivedAt.UTC().Format(time.RFC3339Nano),
			AsOf:       e.live.AsOf,
			AgeSeconds: int64(age / time.Second),
			Stale:      age > liveStaleAfter,
			Jobs:       jobs,
		}
		if adminView {
			slots := e.live.Slots
			m.OperatorID, m.Slots, m.Drain, m.Capabilities = e.operator, &slots, e.live.Drain, e.live.Capabilities
		}
		out.Machines = append(out.Machines, m)
	}
	return reply(w, http.StatusOK, out)
}

// mineMatches: "ran" is a job on a machine I operate.
func mineMatches(mine, me string, o core.WIOwner, operator string) bool {
	reported, assigned, ran := o.Reporter == me, o.Assignee == me, operator == me
	switch mine {
	case api.MineReported:
		return reported
	case api.MineAssigned:
		return assigned
	case api.MineRan:
		return ran
	case api.MineAny:
		return reported || assigned || ran
	}
	return true
}
