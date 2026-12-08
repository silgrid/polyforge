// Command measure-ready-queue measures what a fleet's auto-pull costs the
// AIHub (polyforge#295 QUEUE-LOAD): every host polls every project's ready
// queue every few seconds, and the answer's size and the server's work
// grow with the tickets ready, running and paused. It seeds a throwaway
// AIHub database in a temporary directory with the given scale (the ticket
// bodies random words, about as compressible as prose), serves it with the
// real server in this process, and for each view — the default
// three-segment answer (what a host older than #295 asks for) and
// ?view=items (what a newer host asks for) — reports the answer's raw and
// gzip bytes, the latency of sequential requests, and the CPU this process
// spent per request (the server's work plus a client that only discards
// the gzip bytes, so a small overestimate), then the egress and CPU at the
// fleet's poll rate. Both views run in the same process, one after the
// other, so a busy machine skews them alike; note the load beside the
// numbers. It touches nothing outside its temporary directory.
//
// The server package embeds webui/dist; on a checkout that has not built it,
// lend go a placeholder page through -overlay (as the gates do):
//
//	GOWORK=off go run ./tools/measure-ready-queue                      # ARCH scale
//	GOWORK=off go run ./tools/measure-ready-queue -ready 12 -running 0 -paused 0
//
// Defaults are the ARCH scale of dev.31's measurement: 10 hosts × 3
// projects polled every 5 s (6 requests/s), each project 50 ready,
// 100 running and 10 paused tickets of 18 KB.
//
// -mode claim measures the claim's project-wide holds instead (claim.go),
// at each of -scales (multiples of the live project's size):
//
//	GOWORK=off go run ./tools/measure-ready-queue -mode claim -scales 1,10
package main

import (
	"flag"
	"fmt"
	"io"
	"log"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/git"
	"github.com/silgrid/polyforge/internal/aihub/server"
)

func main() {
	hosts := flag.Int("hosts", 10, "hosts polling")
	projects := flag.Int("projects", 3, "projects, each polled by every host")
	every := flag.Duration("every", 5*time.Second, "one host's poll interval per project")
	ready := flag.Int("ready", 50, "executable ready tickets per project")
	running := flag.Int("running", 100, "running tickets per project")
	paused := flag.Int("paused", 10, "paused tickets per project")
	body := flag.Int("body", 18*1024, "ticket body bytes")
	n := flag.Int("n", 60, "measured requests per view (after 5 warm-up ones)")
	mode := flag.String("mode", "queue", "queue: the ready queue's cost per view; claim: the claim's holds (claim.go)")
	scales := flag.String("scales", "1,10", "claim mode: multiples of the live project's size, comma-separated")
	threshold := flag.Duration("threshold", 50*time.Millisecond, "claim mode: the p95 a components table is weighed against")
	index := flag.Bool("index", false, "claim mode: add an index on work_items(project_id, status) before measuring")
	explain := flag.Bool("explain", false, "claim mode: print each attrs query's plan")
	keep := flag.String("keep", "", "claim mode: keep each scale's database under this directory (scale-<k>) instead of a removed temporary one")
	flag.Parse()
	if *mode == "claim" {
		var ks []int
		for _, f := range strings.Split(*scales, ",") {
			var k int
			if _, err := fmt.Sscanf(strings.TrimSpace(f), "%d", &k); err != nil || k < 1 {
				log.Fatalf("-scales: %q is no positive integer", f)
			}
			ks = append(ks, k)
		}
		runClaim(ks, *body, *n, *threshold, claimOptions{view: true, index: *index, explain: *explain, keep: *keep})
		return
	}
	if *mode != "queue" {
		log.Fatalf("-mode: %q is neither queue nor claim", *mode)
	}

	dir, err := os.MkdirTemp("", "measure-ready-queue-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(dir)
	db, err := core.Open(dir)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	admin := core.NewAdminManager(db)
	u, err := admin.CreateUser("measure", "measure@example.com", "admin", "human")
	if err != nil {
		log.Fatal(err)
	}
	key, err := admin.CreateAPIKey(u.ID, "measure", "")
	if err != nil {
		log.Fatal(err)
	}
	seedStart := time.Now()
	wis := core.NewWIManager(db)
	rng := rand.New(rand.NewSource(295))
	words := vocabulary(rng, 4000)
	bundle := "develop"
	for p := 0; p < *projects; p++ {
		name := fmt.Sprintf("proj%d", p)
		if _, err := admin.CreateProject(core.CreateProjectRequest{Name: name}, u.ID); err != nil {
			log.Fatal(err)
		}
		for i, st := range statuses(*ready, *running, *paused) {
			content := ticket(rng, words, *body)
			wi, err := wis.Create(core.CreateRequest{Project: name, Goal: fmt.Sprintf("%s ticket %d", st, i), Content: &content, Reporter: u.ID, BundleName: &bundle})
			if err != nil {
				log.Fatal(err)
			}
			// a create files draft; the queue reads the status column alone
			if _, err := db.Exec(`UPDATE work_items SET status=?1 WHERE id=?2`, st, wi.ID); err != nil {
				log.Fatal(err)
			}
		}
	}
	gitMgr, err := git.NewManager(dir, core.NewOwnerManager(db))
	if err != nil {
		log.Fatal(err)
	}
	ts := httptest.NewServer(server.New(db, dir, gitMgr))
	defer ts.Close()
	rate := float64(*hosts**projects) / every.Seconds()

	fmt.Printf("scale: %d hosts × %d projects every %s = %.1f requests/s; per project %d ready / %d running / %d paused, %d B bodies (seeded in %s)\n",
		*hosts, *projects, *every, rate, *ready, *running, *paused, *body, time.Since(seedStart).Round(time.Millisecond))
	fmt.Printf("load average at start: %s\n\n", loadavg())
	fmt.Println("| view | answer raw | gzip | latency p50 / p95 | CPU per request | egress at rate | CPU at rate |")
	fmt.Println("|---|---|---|---|---|---|---|")
	for _, v := range []struct{ name, query string }{{"default (three segments)", ""}, {"view=items", "?view=items"}} {
		m := measure(ts.URL+"/api/v1/projects/proj0/ready-queue"+v.query, key.Plain, *n)
		fmt.Printf("| %s | %s | %s | %.1f / %.1f ms | %.1f ms | %s/s | %.3f cores |\n", v.name, size(m.raw), size(m.wire),
			ms(m.p50), ms(m.p95), ms(m.cpu), size(int(float64(m.wire)*rate)), m.cpu.Seconds()*rate)
	}
	fmt.Printf("\nload average at end: %s\n", loadavg())
}

type result struct {
	raw, wire int
	p50, p95  time.Duration
	cpu       time.Duration
}

// measure issues n sequential GETs (after five warm-up ones) accepting
// gzip, reading the wire bytes undecoded; raw is one decoded answer's size.
func measure(url, key string, n int) result {
	plain := get(url, key)
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	one := func() int {
		req, _ := http.NewRequest("GET", url, nil)
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Accept-Encoding", "gzip")
		resp, err := client.Do(req)
		if err != nil {
			log.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			log.Fatalf("GET %s: %d", url, resp.StatusCode)
		}
		k, _ := io.Copy(io.Discard, resp.Body)
		return int(k)
	}
	for i := 0; i < 5; i++ {
		one()
	}
	var lat []time.Duration
	wire := 0
	cpu0 := cpuTime()
	for i := 0; i < n; i++ {
		t := time.Now()
		wire = one()
		lat = append(lat, time.Since(t))
	}
	cpu := (cpuTime() - cpu0) / time.Duration(n)
	sort.Slice(lat, func(i, j int) bool { return lat[i] < lat[j] })
	return result{raw: plain, wire: wire, p50: lat[len(lat)/2], p95: lat[len(lat)*95/100], cpu: cpu}
}

// get answers one decoded answer's byte count.
func get(url, key string) int {
	req, _ := http.NewRequest("GET", url, nil)
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		log.Fatal(err)
	}
	defer resp.Body.Close()
	k, _ := io.Copy(io.Discard, resp.Body)
	return int(k)
}

func statuses(q, r, p int) []string {
	var out []string
	for i := 0; i < q; i++ {
		out = append(out, "ready")
	}
	for i := 0; i < r; i++ {
		out = append(out, "running")
	}
	for i := 0; i < p; i++ {
		out = append(out, "paused")
	}
	return out
}

func vocabulary(rng *rand.Rand, k int) []string {
	out := make([]string, k)
	for i := range out {
		b := make([]byte, 3+rng.Intn(8))
		for j := range b {
			b[j] = byte('a' + rng.Intn(26))
		}
		out[i] = string(b)
	}
	return out
}

// ticket is a body of about size bytes with an acceptance and an analysis
// section (the drain's checks find both), the rest random words.
func ticket(rng *rand.Rand, words []string, size int) string {
	var b strings.Builder
	b.WriteString("## 验收\n\n- AC1 the queue answers\n\n## 分析\n\nmeasured\n\n## 背景\n\n")
	for b.Len() < size {
		b.WriteString(words[rng.Intn(len(words))])
		if rng.Intn(12) == 0 {
			b.WriteString(".\n")
		} else {
			b.WriteByte(' ')
		}
	}
	return b.String()
}

func cpuTime() time.Duration {
	var ru syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &ru); err != nil {
		log.Fatal(err)
	}
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

func loadavg() string {
	b, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return "unknown"
	}
	f := strings.Fields(string(b))
	if len(f) < 3 {
		return "unknown"
	}
	return strings.Join(f[:3], " ")
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

func size(b int) string {
	switch {
	case b >= 1<<20:
		return fmt.Sprintf("%.2f MB", float64(b)/(1<<20))
	case b >= 1<<10:
		return fmt.Sprintf("%.1f KB", float64(b)/(1<<10))
	}
	return fmt.Sprintf("%d B", b)
}
