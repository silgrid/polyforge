// carries: packages/pf-station/src/resources/verifyqueue.ts, packages/pf-core/src/config/daemon.ts

package test

// pf353 capacity drill (opt-in: PF_CAPACITY_DRILL=1; skipped otherwise). N work items run at once on one real
// station, each on a two-step user lane: `work` (the agent's own time: a sleep, staggered per item) then `heavy`,
// which declares the heavy-run admission and burns T CPU threads for S seconds (a test run that fills the host).
// The 1-, 5- and 15-minute load is sampled every 5 s. The drill passes when
//   - the 5-minute load never exceeds the target, and the 1-minute load's p95 stays at or under it;
//   - no heavy run started beside another while the 1-minute load was at or above the load gate.
// PF_CAPACITY_DRILL_EXPECT=over turns it into the contrast run: with the gate opened by PF_CAPACITY_DRILL_CONFIG
// (`max_concurrent_bars = 20` and `bar_load_threshold = 1000`) the 1-minute load must go over the target, which
// shows the check can fail. A burner stops early once the 1-minute load passes PF_CAPACITY_DRILL_ABORT_LOAD.
//
// Knobs (defaults): PF_CAPACITY_DRILL_ITEMS (20), PF_CAPACITY_DRILL_THREADS (the CPUs the station counts),
// PF_CAPACITY_DRILL_SECONDS (60), PF_CAPACITY_DRILL_TARGET (40), PF_CAPACITY_DRILL_ABORT_LOAD (60),
// PF_CAPACITY_DRILL_CONFIG ([daemon] lines, `\n` for a newline; none = every capacity key at its resource default),
// PF_CAPACITY_DRILL_OUT (where samples.csv, runs.csv and summary.json go; default a temporary directory).

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/workflow"
)

const pf353Lane = "capdrill"

// pf353Burner burns T threads for S seconds and stops early once the 1-minute load passes A.
const pf353Burner = `import multiprocessing as m, sys, time
T, S, A = int(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3])
def burn(end):
    while time.time() < end:
        pass
end = time.time() + S
ps = [m.Process(target=burn, args=(end,)) for _ in range(T)]
for p in ps:
    p.start()
while time.time() < end and any(p.is_alive() for p in ps):
    with open('/proc/loadavg') as f:
        if float(f.read().split()[0]) > A:
            break
    time.sleep(1)
for p in ps:
    p.terminate()
for p in ps:
    p.join()
`

func pf353Env(t *testing.T, name string, def float64) float64 {
	t.Helper()
	v := os.Getenv(name)
	if v == "" {
		return def
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil || f <= 0 {
		t.Fatalf("%s=%q: want a number > 0", name, v)
	}
	return f
}

type pf353Sample struct {
	at                   time.Time
	load1, load5, load15 float64
}

func pf353ReadLoad() (pf353Sample, error) {
	raw, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return pf353Sample{}, err
	}
	f := strings.Fields(string(raw))
	if len(f) < 3 {
		return pf353Sample{}, fmt.Errorf("/proc/loadavg: %q", raw)
	}
	s := pf353Sample{at: time.Now()}
	for i, p := range []*float64{&s.load1, &s.load5, &s.load15} {
		if *p, err = strconv.ParseFloat(f[i], 64); err != nil {
			return pf353Sample{}, err
		}
	}
	return s, nil
}

func pf353WriteLane(t *testing.T, workspace string) {
	t.Helper()
	dir := filepath.Join(workflow.UserLanesRoot(workspace), pf353Lane)
	files := map[string]string{
		"workflow.yaml": "contract: 1\nname: " + pf353Lane + "\ndescription: The capacity drill - the agent's own time, then a heavy run under the heavy-run admission.\n" +
			"steps:\n  - id: work\n  - id: heavy\n    resources: { admission: heavy }\n",
		"steps/work.md":  "---\nname: work\ndescription: The agent's own time.\n---\n\n# work\n\n{{principles}}\n\nWork on the ticket and hand off done.\n",
		"steps/heavy.md": "---\nname: heavy\ndescription: A heavy run.\n---\n\n# heavy\n\n{{principles}}\n\nRun the heavy command and hand off done.\n",
	}
	for rel, body := range files {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// pf353Run is one heavy run as its step recorded it: when it started, the 1-minute load then, when it ended.
type pf353Run struct {
	wi         string
	start, end float64
	load       float64
}

func pf353ReadRun(t *testing.T, capDir, wi string) pf353Run {
	t.Helper()
	read := func(name string) []string {
		raw, err := os.ReadFile(filepath.Join(capDir, name))
		if err != nil {
			t.Fatalf("%s: %v", wi, err)
		}
		return strings.Fields(string(raw))
	}
	start, end := read("drill-start.txt"), read("drill-end.txt")
	if len(start) != 2 || len(end) != 1 {
		t.Fatalf("%s: the heavy step's records %q %q", wi, start, end)
	}
	r := pf353Run{wi: wi}
	var err error
	for _, x := range []struct {
		dst *float64
		src string
	}{{&r.start, start[0]}, {&r.load, start[1]}, {&r.end, end[0]}} {
		if *x.dst, err = strconv.ParseFloat(x.src, 64); err != nil {
			t.Fatalf("%s: %v", wi, err)
		}
	}
	return r
}

// pf353CPUs is the CPUs the station counts: a cgroup v2 CPU quota rounded up, else the CPUs this process may use
// (Go's own count does not always read the quota, the station's does).
func pf353CPUs() int {
	n := runtime.NumCPU()
	raw, err := os.ReadFile("/sys/fs/cgroup/cpu.max")
	if err != nil {
		return n
	}
	f := strings.Fields(string(raw))
	if len(f) != 2 || f[0] == "max" {
		return n
	}
	quota, err1 := strconv.ParseFloat(f[0], 64)
	period, err2 := strconv.ParseFloat(f[1], 64)
	if err1 != nil || err2 != nil || quota <= 0 || period <= 0 {
		return n
	}
	return min(n, int(math.Ceil(quota/period)))
}

// pf353Gate is the load gate the station applies: the configured bar_load_threshold, else CPUs less 4 (at least 1).
func pf353Gate(config string) float64 {
	if m := regexp.MustCompile(`(?m)^bar_load_threshold\s*=\s*([0-9.]+)\s*$`).FindStringSubmatch(config); m != nil {
		if f, err := strconv.ParseFloat(m[1], 64); err == nil {
			return f
		}
	}
	return math.Max(float64(pf353CPUs()-4), 1)
}

func TestPF353CapacityDrill(t *testing.T) {
	if os.Getenv("PF_CAPACITY_DRILL") != "1" {
		t.Skip("the capacity drill loads the whole host: set PF_CAPACITY_DRILL=1 (docs: test/pf353_capacity_drill_test.go)")
	}
	items := int(pf353Env(t, "PF_CAPACITY_DRILL_ITEMS", 20))
	threads := int(pf353Env(t, "PF_CAPACITY_DRILL_THREADS", float64(pf353CPUs())))
	seconds := pf353Env(t, "PF_CAPACITY_DRILL_SECONDS", 60)
	target := pf353Env(t, "PF_CAPACITY_DRILL_TARGET", 40)
	abort := pf353Env(t, "PF_CAPACITY_DRILL_ABORT_LOAD", 60)
	expectOver := os.Getenv("PF_CAPACITY_DRILL_EXPECT") == "over"
	extra := strings.ReplaceAll(os.Getenv("PF_CAPACITY_DRILL_CONFIG"), `\n`, "\n")
	gate := pf353Gate(extra)
	out := os.Getenv("PF_CAPACITY_DRILL_OUT")
	if out == "" {
		out = t.TempDir()
	} else if err := os.MkdirAll(out, 0o755); err != nil {
		t.Fatal(err)
	}
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Fatalf("the burner needs python3: %v", err)
	}
	burner := filepath.Join(t.TempDir(), "burn.py")
	if err := os.WriteFile(burner, []byte(pf353Burner), 0o644); err != nil {
		t.Fatal(err)
	}

	inst, _ := newV1InstallTaskRepo(t)
	d := newV1Daemon(t, inst)
	pf353WriteLane(t, d.workspace)
	cfg := filepath.Join(t.TempDir(), "pf353-cli.toml")
	body := "# pf353 capacity drill\n\n[daemon]\n" + extra + "\n\n[workspace.\"" + d.workspace + "\"]\nprojects = [\"" + v1Project + "\"]\n"
	if err := os.WriteFile(cfg, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	d.extraArgs = append(d.extraArgs, "--config", cfg)

	wis := make([]string, items)
	for i := range wis {
		light := 30 + 60*i/items
		heavy := []string{
			`printf '%s %s\n' "$(date +%s.%N)" "$(cut -d' ' -f1 /proc/loadavg)" > drill-start.txt`,
			fmt.Sprintf("%s -I %s %d %g %g", python, burner, threads, seconds, abort),
			`date +%s.%N > drill-end.txt`,
		}
		wis[i] = newWIWithBundle(t, inst, fmt.Sprintf("pf353 capacity drill item %d", i+1), pf353Lane, []map[string]any{
			{"do": "envelope", "id": "work", "outcome": "completed", "run": []string{fmt.Sprintf("sleep %d", light)}},
			{"do": "envelope", "id": "heavy", "outcome": "completed", "run": heavy},
		})
	}
	t.Cleanup(func() {
		for _, wi := range wis {
			killOrphans(wi)
		}
	})

	var (
		mu      sync.Mutex
		samples []pf353Sample
	)
	stop := make(chan struct{})
	sampled := make(chan struct{})
	go func() {
		defer close(sampled)
		tick := time.NewTicker(5 * time.Second)
		defer tick.Stop()
		for {
			if s, err := pf353ReadLoad(); err == nil {
				mu.Lock()
				samples = append(samples, s)
				mu.Unlock()
			}
			select {
			case <-stop:
				return
			case <-tick.C:
			}
		}
	}()

	d.start()
	began := time.Now()
	for _, wi := range wis {
		d.pf(t, "submit", wi)
	}
	bound := time.Duration(float64(items)*seconds*2+900) * time.Second
	for _, wi := range wis {
		inst.waitWIStatus(t, wi, "wrapped", bound-time.Since(began))
	}
	close(stop)
	<-sampled

	runs := make([]pf353Run, 0, items)
	for _, wi := range wis {
		runs = append(runs, pf353ReadRun(t, d.capsuleDir(wi), wi))
	}
	sort.Slice(runs, func(i, j int) bool { return runs[i].start < runs[j].start })

	// heavy starts beside another run: the load gate and the settle held them
	var besideHigh, besideSoon []string
	maxBeside := 0
	for i, r := range runs {
		beside, lastStart := 0, math.Inf(-1)
		for j, o := range runs {
			if j != i && o.start < r.start && r.start < o.end {
				beside++
				lastStart = math.Max(lastStart, o.start)
			}
		}
		maxBeside = max(maxBeside, beside)
		if beside == 0 {
			continue
		}
		if r.load >= gate {
			besideHigh = append(besideHigh, fmt.Sprintf("%s at load %.2f", r.wi, r.load))
		}
		if r.start-lastStart < 59 {
			besideSoon = append(besideSoon, fmt.Sprintf("%s %.0f s after the last start", r.wi, r.start-lastStart))
		}
	}

	ones := make([]float64, len(samples))
	max1, max5 := 0.0, 0.0
	var csv strings.Builder
	csv.WriteString("unix,load1,load5,load15\n")
	for i, s := range samples {
		ones[i] = s.load1
		max1, max5 = math.Max(max1, s.load1), math.Max(max5, s.load5)
		fmt.Fprintf(&csv, "%d,%.2f,%.2f,%.2f\n", s.at.Unix(), s.load1, s.load5, s.load15)
	}
	sort.Float64s(ones)
	p95 := 0.0
	if n := len(ones); n > 0 {
		p95 = ones[min(n-1, int(math.Ceil(0.95*float64(n)))-1)]
	}
	var runsCSV strings.Builder
	runsCSV.WriteString("wi,start,end,load1_at_start\n")
	for _, r := range runs {
		fmt.Fprintf(&runsCSV, "%s,%.3f,%.3f,%.2f\n", r.wi, r.start, r.end, r.load)
	}
	summary := map[string]any{
		"items": items, "cpus": pf353CPUs(), "threads": threads, "seconds": seconds, "target": target, "gate": gate, "config": extra,
		"expect_over": expectOver, "samples": len(samples), "load1_max": max1, "load1_p95": p95, "load5_max": max5,
		"max_runs_beside": maxBeside, "started_beside_at_or_above_gate": besideHigh, "started_beside_within_settle": besideSoon,
		"duration_s": time.Since(began).Seconds(),
	}
	raw, _ := json.MarshalIndent(summary, "", "  ")
	for name, data := range map[string][]byte{"samples.csv": []byte(csv.String()), "runs.csv": []byte(runsCSV.String()), "summary.json": raw} {
		if err := os.WriteFile(filepath.Join(out, name), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("capacity drill: %s (files in %s)", raw, out)

	if len(samples) < 3 {
		t.Fatalf("only %d load samples", len(samples))
	}
	if expectOver {
		if max1 <= target {
			t.Fatalf("contrast run: the 1-minute load peaked at %.2f, not over the target %g — the check could not fail", max1, target)
		}
		return
	}
	if max5 > target || p95 > target {
		t.Errorf("the load went over the target %g: 5-minute max %.2f, 1-minute p95 %.2f", target, max5, p95)
	}
	if len(besideHigh) > 0 {
		t.Errorf("heavy runs started beside another at or above the gate %g: %v", gate, besideHigh)
	}
	if len(besideSoon) > 0 {
		t.Errorf("heavy runs started beside another within the 60 s settle: %v", besideSoon)
	}
}
