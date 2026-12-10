// Package bootloader is stage 0 of the host's two-stage launcher
// (apps/workstation/boot/CONTRACT.md; section numbers below refer to it): the
// image's one program. It knows the image key, the pointer files on the state
// volume, a release's signature and tree digests, the channel's signed Bundle
// manifest (first boot of an empty volume), stage 1's process and fd-3 health
// lines, and the engine gate; nothing about AIHub, tailscaled or ports. It runs
// no interpreter of the image: stage 1, settle and every forwarded command run on
// the release's own runtime/bin/node.
//
// Entry-point reach: the image's CMD and the root one-shot commands of the Linux
// installer and the Mac app run it, and every process of the host may run it as
// `pf` or with a subcommand (status, check, upgrade, …). It holds no secret and
// writes only <state>/components, which the host's root user owns anyway.
//
// Test knobs (never set in images): PF_BOOT_TEST_SCALE multiplies every duration,
// PF_BOOT_TEST_WARP_FD (lines "<ms>") moves the clock forward,
// PF_BOOT_TEST_TRACE (file) records durable-write steps, PF_BOOT_TEST_CRASH_AT
// SIGKILLs the process at that write step, PF_BOOT_TEST_FAIL_AT fails the first
// write step with that label.
package bootloader

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	// Level is the image's level: the stage 0 ABI a Bundle's requires.base is
	// compared with (base.json `level` must equal it).
	Level = 5
	// Stage0 is this implementation's version (base.json `stage0`); the stage 0 ↔
	// stage 1 protocol stays PF_BOOT_ABI 1.
	Stage0 = 3
	// A Bundle's archives and their expanded bytes, at most (launcher/common.mjs maxArchive, maxExpanded).
	maxArchive  = 256 << 20
	maxExpanded = 512 << 20
	nodeArg     = "--disable-warning=ExperimentalWarning"
)

// components maps each Bundle component to its release root (§I2.1), in the
// byte order of the names.
var components = []struct{ name, root string }{
	{"pf", "bin"}, {"runtime", "runtime"}, {"station", "station"}, {"web", "web"}, {"workflows", "workflows"},
}

// The files stage 0 starts, all of them regular files every release must have.
var launcherFiles = []string{"supervise.mjs", "cli.mjs", "settle.mjs"}

const runtimeNode = "runtime/bin/node"

// The channels one key signs; a release installed from any of them still boots.
var channels = []string{"release", "rc", "dev"}

var (
	uuidPattern  = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	codePattern  = regexp.MustCompile(`^[a-z][a-z0-9-]{0,63}$`)
	linePattern  = regexp.MustCompile(`^[A-Z][A-Z0-9-]{0,31}( [\x21-\x7E]{1,200})?$`)
	wordPattern  = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	hex64        = regexp.MustCompile(`^[0-9a-f]{64}$`)
	testVariable = regexp.MustCompile(`^PF_[A-Za-z0-9_]*TEST`)
)

// Failure is a fixed reason code and the exit code it ends a command with.
type Failure struct {
	Code string
	Exit int
}

func (f *Failure) Error() string { return f.Code }

func failure(code string) *Failure { return &Failure{code, 70} }

// raise ends the current command with code: a failed durable write and a refusal
// deep in a command unwind to Main, or to the one caller that recovers it.
func raise(code string, exit int) { panic(&Failure{code, exit}) }

// Durations in (scaled) milliseconds, §I1.10.
var scale = func() float64 {
	if v, err := strconv.ParseFloat(os.Getenv("PF_BOOT_TEST_SCALE"), 64); err == nil && v > 0 {
		return v
	}
	return 1
}()

var T = struct {
	watchdog, readyCap, stable, grace, kill, startup, steady, restart, hold, loop, backoffMax, settle float64
}{
	60 * 1000 * scale, 1800 * 1000 * scale, 15 * 1000 * scale, 85 * 1000 * scale, 5 * 1000 * scale,
	60 * 1000 * scale, 600 * 1000 * scale, 1 * 1000 * scale, 300 * 1000 * scale, 900 * 1000 * scale,
	60 * 1000 * scale, 1800 * 1000 * scale,
}

// ---- clock: monotonic and wall time share a test-only warp offset ----

var (
	started = time.Now()
	warp    atomic.Int64 // milliseconds
	wake    = make(chan struct{}, 1)
)

func mono() float64 { return float64(time.Since(started))/1e6 + float64(warp.Load()) }
func wallNow() time.Time {
	return time.Now().Add(time.Duration(warp.Load()) * time.Millisecond).UTC()
}

// iso is Date.prototype.toISOString's form (§I1.3).
func iso() string { return wallNow().Format("2006-01-02T15:04:05.000Z") }
func nudge() {
	select {
	case wake <- struct{}{}:
	default:
	}
}
func ms(v float64) time.Duration { return time.Duration(v * float64(time.Millisecond)) }

// waitAny returns after d milliseconds of (warpable) time or at the next nudge.
func waitAny(d float64) {
	if d <= 0 {
		return
	}
	timer := time.NewTimer(ms(d))
	defer timer.Stop()
	select {
	case <-wake:
	case <-timer.C:
	}
}

func watchWarp() {
	fd, err := strconv.Atoi(os.Getenv("PF_BOOT_TEST_WARP_FD"))
	if err != nil {
		return
	}
	f := os.NewFile(uintptr(fd), "warp")
	if f == nil {
		return
	}
	go func() {
		scanner := bufio.NewScanner(f)
		for scanner.Scan() {
			n, _ := strconv.ParseFloat(strings.TrimSpace(scanner.Text()), 64)
			warp.Add(int64(n))
			nudge()
		}
	}()
}

// ---- logging (§I1.19) ----

var (
	logMu     sync.Mutex
	logToFile bool
	lineLogs  int
	logValue  = regexp.MustCompile(`[^A-Za-z0-9._:/+-]`)
)

// logEvent writes "<time> bootloader <code> k=v…" to stderr and, during boot and
// offline revert, to <c>/boot.log (rotated at 1 MiB). kv are key, value pairs.
func logEvent(code string, kv ...any) {
	var b strings.Builder
	b.WriteString(iso() + " bootloader " + code)
	for i := 0; i+1 < len(kv); i += 2 {
		v := ""
		if kv[i+1] != nil {
			v = fmt.Sprint(kv[i+1])
		}
		v = logValue.ReplaceAllString(v, "_")
		if v == "" {
			v = "-"
		}
		b.WriteString(fmt.Sprintf(" %s=%s", kv[i], v))
	}
	line := b.String() + "\n"
	logMu.Lock()
	defer logMu.Unlock()
	os.Stderr.WriteString(line)
	if !logToFile {
		return
	}
	file := at("boot.log")
	if info, err := os.Stat(file); err == nil && info.Size() >= 1<<20 {
		os.Rename(file, at("boot.log.1"))
	}
	if f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
		f.WriteString(line)
		f.Close()
	}
}

var steps int

func trace(what ...any) {
	file := os.Getenv("PF_BOOT_TEST_TRACE")
	if file == "" {
		return
	}
	parts := make([]string, len(what))
	for i, w := range what {
		parts[i] = fmt.Sprint(w)
	}
	if f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
		f.WriteString(strings.Join(parts, " ") + "\n")
		f.Close()
	}
}

// step marks a durable-write step: power-loss tests kill the process here (§I1.21).
func step(label string) {
	steps++
	trace("step", steps, label)
	if strconv.Itoa(steps) == os.Getenv("PF_BOOT_TEST_CRASH_AT") {
		syscall.Kill(os.Getpid(), syscall.SIGKILL)
		select {}
	}
	if strings.TrimSpace(label) == os.Getenv("PF_BOOT_TEST_FAIL_AT") {
		os.Unsetenv("PF_BOOT_TEST_FAIL_AT")
		panic(errInjected)
	}
}

var errInjected = fmt.Errorf("injected")

// ---- paths ----

var (
	bootstrap string // the directory of this executable: base.json and channel.json beside it
	stateDir  string
	C         string // <state>/components
	releases  string
)

func at(name string) string        { return filepath.Join(C, name) }
func dirOf(r *Ref) string          { return filepath.Join(releases, r.ID) }
func nodeOf(dir string) string     { return filepath.Join(dir, runtimeNode) }
func launcherOf(dir string) string { return filepath.Join(dir, "station", "launcher") }

func initPaths() {
	self, err := os.Executable()
	if err == nil {
		if real, err := filepath.EvalSymlinks(self); err == nil {
			self = real
		}
	}
	bootstrap = filepath.Dir(self)
	stateDir = os.Getenv("PF_STATION_STATE")
	if stateDir == "" {
		stateDir = "/var/lib/polyforge/station"
	}
	C = filepath.Join(stateDir, "components")
	releases = filepath.Join(C, "releases")
}

// Main runs one command line (os.Args) and answers the exit code; boot, the
// forwarded commands and run-pf never return.
func Main(args []string) (code int) {
	syscall.Umask(0o022)
	initPaths()
	name := filepath.Base(args[0])
	argv := args[1:]
	if name == "pf" {
		argv = append([]string{"run-pf"}, argv...)
	}
	defer func() {
		r := recover()
		if r == nil {
			return
		}
		f, ok := r.(*Failure)
		if !ok {
			logEvent("stage0-internal")
			trace("internal", strconv.Quote(fmt.Sprint(r)))
			f = failure("stage0-internal")
		}
		killRunning()
		os.Stderr.WriteString(f.Code + "\n")
		code = f.Exit
	}()
	if len(argv) == 0 {
		raise("usage", 2)
	}
	command, rest := argv[0], argv[1:]
	if command == "engine-gate" {
		return engineGate(rest)
	}
	if (command == "boot" || command == "status" || command == "self-check") && len(rest) > 0 || command == "supervise" {
		raise("usage", 2)
	}
	img = loadImage()
	switch command {
	case "boot":
		return boot()
	case "run-pf":
		runPf(rest)
	case "status":
		status()
		return 0
	case "self-check":
		selfCheck()
		return 0
	case "revert":
		return revert(rest)
	default:
		forward(argv)
	}
	return 0
}
