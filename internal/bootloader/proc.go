package bootloader

import (
	"bytes"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// scrubbedEnv is the inherited environment without the PF_*TEST* switches: no such
// variable reaches stage 1 or pf, except PF_LAUNCHER_TEST_BOOTSTRAP naming this
// stage 0's own directory (it cannot become another trust anchor).
func scrubbedEnv() map[string]string {
	env := map[string]string{}
	for _, kv := range os.Environ() {
		k, v, _ := strings.Cut(kv, "=")
		if testVariable.MatchString(k) && !(k == "PF_LAUNCHER_TEST_BOOTSTRAP" && sameDir(v, bootstrap)) {
			continue
		}
		env[k] = v
	}
	return env
}

func sameDir(a, b string) bool {
	ra, err1 := filepath.EvalSymlinks(a)
	rb, err2 := filepath.EvalSymlinks(b)
	return err1 == nil && err2 == nil && ra == rb
}

func envList(env map[string]string) []string {
	out := make([]string, 0, len(env))
	for k, v := range env {
		out = append(out, k+"="+v)
	}
	return out
}

// childEnv is §I1.8's environment for stage 1 started from release r in dir.
func childEnv(r *Ref, dir, mode, transition string, fd3 bool) []string {
	env := scrubbedEnv()
	for k := range env {
		if strings.HasPrefix(k, "PF_BOOT_") {
			delete(env, k)
		}
	}
	id, version := "", img.version
	if r != nil {
		id, version = r.ID, r.Version
	}
	for k, v := range map[string]string{"PF_BOOT_ABI": "1", "PF_STATION_LAUNCHER": "m1", "PF_BOOT_MODE": mode,
		"PF_BOOT_RELEASE": id, "PF_BOOT_RELEASE_DIR": dir, "PF_BOOT_VERSION": version, "PF_BOOT_FOSTER": "0",
		"PF_BOOT_TRANSITION": transition, "PF_BOOT_BASE_LEVEL": strconv.FormatInt(img.level, 10),
		"PF_BOOT_IMAGE_VERSION": img.version, "PF_BOOT_STATE_DIR": C} {
		env[k] = v
	}
	if fd3 {
		env["PF_BOOT_FD"] = "3"
	}
	return envList(env)
}

// child is one stage 1 process group (resident or settle).
type child struct {
	cmd      *exec.Cmd
	pid      int
	start    float64
	exitCh   chan struct{}
	exited   bool
	code     *int
	signal   string
	spawnErr bool

	conn       net.Conn
	readerDone chan struct{}
	mu         sync.Mutex
	queue      [][]byte // nil entry: an overlong line was discarded

	r          *Ref
	trial      *transition
	transition string
	lastLine   float64
	ready      bool
	readyAt    float64
	committed  bool
	commitFail bool
	fail       string
	reason     string
	stopped    bool
	exitedAt   float64
}

// spawnGroup starts the release dir's Node with args in a new session (its pgid
// is its pid); with fd3, a socketpair end is its fd 3.
func spawnGroup(dir string, args []string, env []string, fd3 bool) *child {
	c := &child{start: mono(), exitCh: make(chan struct{})}
	cmd := exec.Command(nodeOf(dir), append([]string{nodeArg}, args...)...)
	cmd.Dir, cmd.Env = dir, env
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	var mine *os.File
	if fd3 {
		fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
		if err == nil {
			mine = os.NewFile(uintptr(fds[0]), "fd3")
			theirs := os.NewFile(uintptr(fds[1]), "fd3-child")
			cmd.ExtraFiles = []*os.File{theirs}
			defer theirs.Close()
		}
	}
	c.cmd = cmd
	if err := cmd.Start(); err != nil {
		c.spawnErr, c.exited = true, true
		close(c.exitCh)
		if mine != nil {
			mine.Close()
		}
		return c
	}
	c.pid = cmd.Process.Pid
	if mine != nil {
		conn, err := net.FileConn(mine)
		mine.Close()
		if err == nil {
			c.conn = conn
			c.readerDone = make(chan struct{})
			go c.read()
		}
	}
	go func() {
		cmd.Wait()
		if ws, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok {
			if ws.Signaled() {
				c.signal = unix.SignalName(ws.Signal())
			} else {
				code := ws.ExitStatus()
				c.code = &code
			}
		}
		close(c.exitCh)
		nudge()
	}()
	return c
}

// read splits fd 3 into lines (§I1.9) for the supervising loop; a line over 256
// bytes is dropped up to its LF.
func (c *child) read() {
	defer close(c.readerDone)
	var buf []byte
	discard := false
	chunk := make([]byte, 4096)
	for {
		n, err := c.conn.Read(chunk)
		buf = append(buf, chunk[:n]...)
		for {
			i := bytes.IndexByte(buf, '\n')
			if i < 0 {
				break
			}
			line := append([]byte(nil), buf[:i]...)
			buf = buf[i+1:]
			if discard {
				discard = false
			} else {
				c.push(line)
			}
		}
		if len(buf) > 256 {
			if !discard {
				c.push(nil)
			}
			discard = true
			buf = nil
		}
		if err != nil {
			return
		}
	}
}

func (c *child) push(line []byte) {
	c.mu.Lock()
	c.queue = append(c.queue, line)
	c.mu.Unlock()
	nudge()
}

func (c *child) take() [][]byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	q := c.queue
	c.queue = nil
	return q
}

// reaped reports whether the leader exited; the lines it wrote before that are
// read first (briefly: a descendant may hold fd 3 open).
func (c *child) reaped() bool {
	select {
	case <-c.exitCh:
	default:
		return false
	}
	if c.conn != nil && !c.exited {
		c.conn.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
		<-c.readerDone
	}
	return true
}

func groupGone(pgid int) bool { return syscall.Kill(-pgid, 0) == syscall.ESRCH }

// stopGroup is P (§I1.10): SIGTERM the group, wait up to 85 s, SIGKILL, up to 5 s.
func stopGroup(pid int, id string) {
	if pid == 0 {
		return
	}
	begin := mono()
	syscall.Kill(-pid, syscall.SIGTERM)
	for !groupGone(pid) && mono()-begin < T.grace {
		time.Sleep(10 * time.Millisecond)
	}
	killed := !groupGone(pid)
	if killed {
		syscall.Kill(-pid, syscall.SIGKILL)
		end := mono()
		for !groupGone(pid) && mono()-end < T.kill {
			time.Sleep(10 * time.Millisecond)
		}
	}
	k := 0
	if killed {
		k = 1
	}
	logEvent("stop", "id", id, "ms", int64(mono()-begin), "killed", k)
}

var current *child

// killRunning kills the running stage 1 group when stage 0 itself fails.
func killRunning() {
	if current != nil && current.pid != 0 {
		syscall.Kill(-current.pid, syscall.SIGKILL)
	}
}
