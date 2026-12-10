package bootloader

import (
	"bufio"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// The engine gate: Kiri's engine (`kiri daemon`) runs as root; enter-station.sh
// starts this gate in its own session when the container is privileged. It only
// runs the engine the station installed on the state volume, for stage 1, which
// supervises it (launcher/container-engine.mjs).
//
// One socket, <root>/run/polyforge/engine.sock, owner's, 0600: every process of
// that user reaches it, a step agent included (it may run the installed engine
// through it; the engine's own socket is meant for them anyway). One connection
// is one run of the engine. Its one request, the first line, is
// {"run":"<x.y.z>"}; the gate runs <state>/containers/bin/<version>/kiri as root —
// it and kiri-init beside it regular files whose real path is that very path —
// with fixed arguments (`daemon`) and a fixed environment, never a caller's;
// one engine at a time. It answers JSON lines: {"started":<pid>}, the engine's
// output as {"out":"…"}, then {"exit":{"code","signal"}}; or one {"error":"<code>"}
// (request-invalid, engine-busy, engine-not-installed, engine-data-invalid,
// engine-start-failed). The engine stops when its connection ends: SIGTERM, then
// SIGKILL of its process group after gateStop (Kiri stops its containers within
// about 132 s). The gate's own SIGTERM stops the engine the same way.
//
// The engine's data stays on the state volume: HOME is <state>/containers/home,
// /var/lib/kiri a symbolic link to <state>/containers/lib, both root's, 0700. Its
// socket is /run/kiri/docker.sock, group the owner's (KIRI_SOCKET_GROUP), and
// /var/run/docker.sock leads to it when nothing else is there.
//
//	bootloader engine-gate --state DIR --owner UID:GID [--root DIR]   (--root: tests only)

var (
	engineVersion = regexp.MustCompile(`^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$`)
	ownerPattern  = regexp.MustCompile(`^(0|[1-9]\d{0,9}):(0|[1-9]\d{0,9})$`)
	proxyKeys     = []string{"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"}
	gateStop      = func() time.Duration {
		if v, err := strconv.Atoi(os.Getenv("PF_GATE_TEST_STOP_MS")); err == nil && v > 0 {
			return time.Duration(v) * time.Millisecond
		}
		return 140 * time.Second
	}()
)

const gateUsage = "usage: bootloader engine-gate --state DIR --owner UID:GID [--root DIR]"

type gatePaths struct {
	socket, engineSocket, varLib, dockerSock, group, containers, home, lib string
}

func pathsOf(root, state string) gatePaths {
	containers := filepath.Join(state, "containers")
	return gatePaths{filepath.Join(root, "run/polyforge/engine.sock"), filepath.Join(root, "run/kiri/docker.sock"),
		filepath.Join(root, "var/lib/kiri"), filepath.Join(root, "var/run/docker.sock"), filepath.Join(root, "etc/group"),
		containers, filepath.Join(containers, "home"), filepath.Join(containers, "lib")}
}

// requestedVersion is the version of exactly {"run":"<version>"}, else "".
func requestedVersion(line string) string {
	o, ok := parseObject([]byte(line))
	v, okV := o.str("run")
	if !ok || !o.keysAre("run") || !okV || !engineVersion.MatchString(v) {
		return ""
	}
	return v
}

func realOrNone(path string) string {
	p, err := filepath.EvalSymlinks(path)
	if err != nil {
		return ""
	}
	abs, _ := filepath.Abs(p)
	return abs
}

// installedEngine is the engine directory of version when kiri and kiri-init are
// executable regular files whose real path is the path asked for.
func installedEngine(p gatePaths, version string) string {
	state := realOrNone(filepath.Join(p.containers, ".."))
	if state == "" {
		return ""
	}
	dir := filepath.Join(state, "containers", "bin", version)
	for _, name := range []string{"kiri", "kiri-init"} {
		path := filepath.Join(dir, name)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o100 == 0 || realOrNone(path) != path {
			return ""
		}
	}
	return dir
}

func ownDirectory(path string) bool {
	if err := os.Mkdir(path, 0o700); err != nil && !os.IsExist(err) {
		return false
	}
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return false
	}
	return os.Chown(path, os.Getuid(), os.Getgid()) == nil && os.Chmod(path, 0o700) == nil
}

func pointLink(link, target string, replace bool) bool {
	os.MkdirAll(filepath.Dir(link), 0o755)
	info, err := os.Lstat(link)
	if err == nil && info.Mode()&os.ModeSymlink == 0 {
		return false
	}
	if err == nil {
		if current, _ := os.Readlink(link); current == target {
			return true
		}
		if !replace {
			return false
		}
		os.Remove(link)
	}
	return os.Symlink(target, link) == nil
}

func groupName(file string, gid int) string {
	b, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(b), "\n") {
		parts := strings.Split(line, ":")
		if len(parts) > 2 && parts[0] != "" && parts[2] == strconv.Itoa(gid) {
			return parts[0]
		}
	}
	return ""
}

func prepareEngine(p gatePaths) bool {
	if info, err := os.Lstat(p.containers); err != nil || !info.IsDir() {
		return false
	}
	if !ownDirectory(p.home) || !ownDirectory(p.lib) || !pointLink(p.varLib, p.lib, true) {
		return false
	}
	os.MkdirAll(filepath.Dir(p.engineSocket), 0o755)
	// Only when nothing is there: a Docker socket someone mounted stays theirs.
	pointLink(p.dockerSock, p.engineSocket, false)
	return true
}

func engineEnv(p gatePaths, dir, group string) []string {
	env := []string{"PATH=" + dir + ":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=" + p.home,
		"LANG=C.UTF-8", "KIRI_SOCKET=" + p.engineSocket}
	if group != "" {
		env = append(env, "KIRI_SOCKET_GROUP="+group)
	}
	for _, k := range proxyKeys {
		if v := os.Getenv(k); v != "" {
			env = append(env, k+"="+v)
		}
	}
	return env
}

type engineRun struct {
	cmd      *exec.Cmd
	stopping bool
	done     chan struct{}
}

type gate struct {
	paths gatePaths
	gid   int
	mu    sync.Mutex
	run   *engineRun
	gone  sync.WaitGroup
}

type gateConn struct {
	conn net.Conn
	mu   sync.Mutex
}

func (c *gateConn) say(v any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.conn.Write(append(marshal(v), '\n'))
}

func gateNote(text string) { os.Stderr.WriteString("engine-gate " + text + "\n") }

func (g *gate) stop(run *engineRun) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if run.stopping {
		return
	}
	select {
	case <-run.done:
		return
	default:
	}
	run.stopping = true
	syscall.Kill(run.cmd.Process.Pid, syscall.SIGTERM)
	go func() {
		select {
		case <-run.done:
		case <-time.After(gateStop):
			syscall.Kill(-run.cmd.Process.Pid, syscall.SIGKILL)
		}
	}()
}

func (g *gate) serve(conn net.Conn) {
	c := &gateConn{conn: conn}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	reader := bufio.NewReaderSize(conn, 512)
	line, err := readRequestLine(reader)
	conn.SetReadDeadline(time.Time{})
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return
	}
	version := ""
	if err == nil {
		version = requestedVersion(line)
	}
	if version == "" {
		c.say(map[string]string{"error": "request-invalid"})
		return
	}
	g.mu.Lock()
	if g.run != nil {
		g.mu.Unlock()
		c.say(map[string]string{"error": "engine-busy"})
		return
	}
	dir := installedEngine(g.paths, version)
	if dir == "" {
		g.mu.Unlock()
		c.say(map[string]string{"error": "engine-not-installed"})
		return
	}
	if !prepareEngine(g.paths) {
		g.mu.Unlock()
		c.say(map[string]string{"error": "engine-data-invalid"})
		return
	}
	cmd := exec.Command(filepath.Join(dir, "kiri"), "daemon")
	cmd.Dir, cmd.Env = g.paths.home, engineEnv(g.paths, dir, groupName(g.paths.group, g.gid))
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	stdout, _ := cmd.StdoutPipe()
	stderr, _ := cmd.StderrPipe()
	if err := cmd.Start(); err != nil {
		g.mu.Unlock()
		gateNote("engine-start-failed")
		c.say(map[string]string{"error": "engine-start-failed"})
		return
	}
	run := &engineRun{cmd: cmd, done: make(chan struct{})}
	g.run = run
	g.gone.Add(1)
	g.mu.Unlock()
	gateNote("engine-started " + version)
	c.say(map[string]int{"started": cmd.Process.Pid})
	var output sync.WaitGroup
	for _, stream := range []io.Reader{stdout, stderr} {
		output.Add(1)
		go func() {
			defer output.Done()
			buf := make([]byte, 16<<10)
			for {
				n, err := stream.Read(buf)
				if n > 0 {
					c.say(map[string]string{"out": strings.ToValidUTF8(string(buf[:n]), "�")})
				}
				if err != nil {
					return
				}
			}
		}()
	}
	// The launcher's end (a stop, its exit, its crash): the engine goes too.
	go func() {
		io.Copy(io.Discard, reader)
		g.stop(run)
	}()
	output.Wait()
	cmd.Wait()
	ws, _ := cmd.ProcessState.Sys().(syscall.WaitStatus)
	var code, sig any
	if ws.Signaled() {
		sig = unix.SignalName(ws.Signal())
		gateNote("engine-exited " + unix.SignalName(ws.Signal()))
	} else {
		code = ws.ExitStatus()
		gateNote("engine-exited " + strconv.Itoa(ws.ExitStatus()))
	}
	g.mu.Lock()
	close(run.done)
	if g.run == run {
		g.run = nil
	}
	g.mu.Unlock()
	c.say(map[string]any{"exit": map[string]any{"code": code, "signal": sig}})
	g.gone.Done()
}

// readRequestLine is the first line, at most 256 bytes before its LF.
func readRequestLine(r *bufio.Reader) (string, error) {
	var b []byte
	for len(b) <= 256 {
		c, err := r.ReadByte()
		if err != nil {
			return "", err
		}
		if c == '\n' {
			return string(b), nil
		}
		b = append(b, c)
	}
	return "", errors.New("request too long")
}

func engineGate(args []string) int {
	opts := map[string]string{}
	for i := 0; i < len(args); i += 2 {
		key := args[i]
		if (key != "--state" && key != "--owner" && key != "--root") || i+1 >= len(args) || opts[key] != "" {
			os.Stderr.WriteString(gateUsage + "\n")
			return 2
		}
		opts[key] = args[i+1]
	}
	owner := ownerPattern.FindStringSubmatch(opts["--owner"])
	root := opts["--root"]
	if root == "" {
		root = "/"
	}
	if !strings.HasPrefix(opts["--state"], "/") || owner == nil || !strings.HasPrefix(root, "/") {
		os.Stderr.WriteString(gateUsage + "\n")
		return 2
	}
	uid, _ := strconv.Atoi(owner[1])
	gid, _ := strconv.Atoi(owner[2])
	g := &gate{paths: pathsOf(root, opts["--state"]), gid: gid}
	os.MkdirAll(filepath.Dir(g.paths.socket), 0o755)
	os.Remove(g.paths.socket)
	mask := syscall.Umask(0o177)
	listener, err := net.Listen("unix", g.paths.socket)
	syscall.Umask(mask)
	if err != nil {
		gateNote("listen-failed")
		return 1
	}
	os.Chown(g.paths.socket, uid, gid)
	os.Chmod(g.paths.socket, 0o600)
	gateNote("listening")
	signals := make(chan os.Signal, 2)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-signals
		listener.Close()
		g.mu.Lock()
		run := g.run
		g.mu.Unlock()
		if run != nil {
			g.stop(run)
		}
		g.gone.Wait()
		os.Exit(0)
	}()
	for {
		conn, err := listener.Accept()
		if err != nil {
			select {}
		}
		go g.serve(conn)
	}
}
