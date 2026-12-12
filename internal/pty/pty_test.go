//go:build darwin || linux

package pty

import (
	"bufio"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "--test-pty-helper":
			os.Exit(run(os.Args[2:], openPTY))
		case "--test-pty-child":
			os.Exit(terminalChild(os.Args[2]))
		}
	}
	os.Exit(m.Run())
}

func terminalChild(mode string) int {
	tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer tty.Close()
	printSize := func() {
		size, err := unix.IoctlGetWinsize(int(tty.Fd()), unix.TIOCGWINSZ)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Printf("%dx%d\n", size.Col, size.Row)
	}
	if mode == "exchange" {
		printSize()
		line, err := bufio.NewReader(os.Stdin).ReadString('\n')
		if err != nil || line != "hello PTY\n" {
			return 1
		}
		printSize()
		fmt.Fprint(os.Stderr, "stderr:", strings.Repeat("x", 20000), "\n")
		return 42
	}
	fmt.Printf("ready %d\n", os.Getpid())
	switch mode {
	case "crash":
		_ = unix.Kill(os.Getpid(), unix.SIGKILL)
		return 1
	case "close-terminal":
		_ = tty.Close()
		_ = os.Stdin.Close()
		_ = os.Stdout.Close()
		_ = os.Stderr.Close()
		time.Sleep(30 * time.Second)
		return 1
	}
	_, _ = bufio.NewReader(os.Stdin).ReadByte()
	return 1
}

func helperCommand(t *testing.T, args ...string) *exec.Cmd {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, exe, append([]string{"--test-pty-helper"}, args...)...)
	cmd.Dir = t.TempDir()
	cmd.Env = []string{"HOME=" + cmd.Dir, "TMPDIR=" + cmd.Dir}
	return cmd
}

func start(t *testing.T, mode string) (*exec.Cmd, io.WriteCloser, *bufio.Reader) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := helperCommand(t, "80", "24", exe, "--test-pty-child", mode)
	cmd.Stderr = os.Stderr
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = in.Close()
		if cmd.ProcessState == nil {
			_ = cmd.Wait()
		}
	})
	return cmd, in, bufio.NewReader(out)
}

func line(t *testing.T, r *bufio.Reader) string {
	t.Helper()
	got, err := r.ReadString('\n')
	if err != nil {
		t.Fatalf("read terminal: %q, %v", got, err)
	}
	return strings.TrimSuffix(got, "\r\n")
}

func exitCode(t *testing.T, cmd *exec.Cmd, want int) {
	t.Helper()
	err := cmd.Wait()
	if got := cmd.ProcessState.ExitCode(); got != want {
		t.Fatalf("exit = %d (%v), want %d", got, err, want)
	}
}

func TestExchange(t *testing.T) {
	cmd, in, out := start(t, "exchange")
	if got := line(t, out); got != "80x24" {
		t.Fatalf("initial size: %q", got)
	}
	if _, err := io.WriteString(in, `{"type":"resize","cols":101,`); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintf(in, "\"rows\":32}\n{\"type\":\"input\",\"data\":%q}\n", base64.StdEncoding.EncodeToString([]byte("hello PTY\n"))); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"hello PTY", "101x32", "stderr:" + strings.Repeat("x", 20000)} {
		if got := line(t, out); got != want {
			t.Fatalf("terminal line: got %.60q (%d bytes), want %.60q (%d bytes)", got, len(got), want, len(want))
		}
	}
	exitCode(t, cmd, 42)
}

func TestTerminalStops(t *testing.T) {
	for _, tc := range []struct {
		name, mode, frame string
		code              int
	}{
		{name: "stdin EOF", mode: "read"},
		{name: "last slave closes", mode: "close-terminal"},
		{name: "child crash", mode: "crash", code: 256 - int(unix.SIGKILL)},
		{name: "invalid resize", mode: "read", frame: "{\"type\":\"resize\",\"cols\":401,\"rows\":10}\n", code: 125},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd, in, out := start(t, tc.mode)
			ready := line(t, out)
			pid, err := strconv.Atoi(strings.TrimPrefix(ready, "ready "))
			if err != nil || pid <= 0 || !strings.HasPrefix(ready, "ready ") {
				t.Fatalf("expected child readiness, got %q", ready)
			}
			if tc.frame != "" {
				if _, err := io.WriteString(in, tc.frame); err != nil {
					t.Fatal(err)
				}
			} else if tc.name == "stdin EOF" {
				if err := in.Close(); err != nil {
					t.Fatal(err)
				}
			}
			exitCode(t, cmd, tc.code)
			if err := unix.Kill(pid, 0); err != unix.ESRCH {
				t.Fatalf("child %d not reaped: %v", pid, err)
			}
		})
	}
}

func TestInvalidStart(t *testing.T) {
	for _, tc := range []struct {
		args []string
		code int
	}{
		{[]string{"1", "24", "/unused"}, 125},
		{[]string{"80", "24", "/does-not-exist/pf-pty-test"}, 126},
	} {
		cmd := helperCommand(t, tc.args...)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		exitCode(t, cmd, tc.code)
	}
}
