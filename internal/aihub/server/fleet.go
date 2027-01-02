package server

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

const liveStaleAfter = 2 * time.Minute

const maxLiveBytes = 256 << 10

// Never changed once kept (put replaces it whole): snapshots share it.
type liveEntry struct {
	operator   string
	receivedAt time.Time
	asOf       time.Time
	live       api.MachineLive
}

// The mutex is never held across I/O.
type liveTable struct {
	mu      sync.Mutex
	now     func() time.Time
	entries map[string]liveEntry
}

func newLiveTable() *liveTable {
	return &liveTable{now: time.Now, entries: map[string]liveEntry{}}
}

func (t *liveTable) prune(now time.Time, dropAfter time.Duration) {
	for id, e := range t.entries {
		if now.Sub(e.receivedAt) > dropAfter {
			delete(t.entries, id)
		}
	}
}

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

func (t *liveTable) publicButlers(dropAfter time.Duration) []string {
	entries, _ := t.snapshot(dropAfter)
	var butlers []string
	for machine, e := range entries {
		for _, j := range e.live.Jobs {
			if j.Public {
				butlers = append(butlers, core.ButlerOn(machine, j.WI))
			}
		}
	}
	return butlers
}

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
			if !ok || o.Deleted || (readable != nil && !canRead[o.ProjectID]) {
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
