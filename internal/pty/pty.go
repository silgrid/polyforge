//go:build darwin || linux

package pty

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

func run(args []string, open func() (int, *os.File, error)) int {
	if len(args) < 3 || !filepath.IsAbs(args[2]) {
		return fail(125, fmt.Errorf("usage: pf-pty cols rows /absolute/program [args...]"))
	}
	cols, colErr := strconv.Atoi(args[0])
	rows, rowErr := strconv.Atoi(args[1])
	if colErr != nil || rowErr != nil || !validSize(cols, rows) {
		return fail(125, fmt.Errorf("invalid terminal size"))
	}
	master, slave, err := open()
	if err != nil {
		return fail(126, err)
	}
	if err := resize(master, cols, rows); err != nil {
		slave.Close()
		unix.Close(master)
		return fail(126, err)
	}
	cmd := exec.Command(args[2], args[3:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}
	err = cmd.Start()
	_ = slave.Close()
	if err != nil {
		unix.Close(master)
		return fail(126, err)
	}
	wait := make(chan int, 1)
	go func() {
		_ = cmd.Wait()
		status := cmd.ProcessState.Sys().(syscall.WaitStatus)
		if status.Signaled() {
			wait <- 256 - int(status.Signal())
		} else {
			wait <- status.ExitStatus()
		}
	}()
	code, reaped, err := relay(master, wait)
	_ = unix.Close(master)
	if !reaped {
		_ = cmd.Process.Kill()
		<-wait
	}
	if err != nil {
		return fail(125, err)
	}
	return code
}

func fail(code int, err error) int {
	fmt.Fprintln(os.Stderr, "pf-pty:", err)
	return code
}

func validSize(cols, rows int) bool {
	return cols >= 2 && cols <= 400 && rows >= 1 && rows <= 200
}

func resize(fd, cols, rows int) error {
	return unix.IoctlSetWinsize(fd, unix.TIOCSWINSZ, &unix.Winsize{Col: uint16(cols), Row: uint16(rows)})
}

func frames(fd int, pending, input []byte) ([]byte, []byte, error) {
	for {
		line, rest, ok := bytes.Cut(pending, []byte{'\n'})
		if !ok {
			return pending, input, nil
		}
		var msg struct {
			Type string
			Data []byte
			Cols int
			Rows int
		}
		if err := json.Unmarshal(line, &msg); err != nil {
			return nil, nil, err
		}
		switch msg.Type {
		case "input":
			input = append(input, msg.Data...)
		case "resize":
			if !validSize(msg.Cols, msg.Rows) {
				return nil, nil, fmt.Errorf("invalid terminal size")
			}
			if err := resize(fd, msg.Cols, msg.Rows); err != nil {
				return nil, nil, err
			}
		default:
			return nil, nil, fmt.Errorf("unknown terminal frame type %q", msg.Type)
		}
		pending = rest
	}
}

func relay(master int, wait <-chan int) (code int, reaped bool, err error) {
	flags, err := unix.FcntlInt(1, unix.F_GETFL, 0)
	if err != nil {
		return 0, false, err
	}
	if err := unix.SetNonblock(1, true); err != nil {
		return 0, false, err
	}
	defer unix.FcntlInt(1, unix.F_SETFL, flags)

	var inBuf, outBuf [8192]byte
	var pending, input, output []byte
	var terminalEOF time.Time
	for {
		select {
		case code = <-wait:
			reaped, wait = true, nil
		default:
		}
		// A last slave close can precede a waitable exit: do not lose the exit status in that gap.
		if !terminalEOF.IsZero() && (reaped || time.Since(terminalEOF) >= time.Second) {
			return code, reaped, nil
		}

		// Poll both directions, so an unread PTY or output pipe cannot prevent a stdin hangup.
		fds := [3]unix.PollFd{{Fd: 0, Events: unix.POLLIN}, {Fd: -1}, {Fd: -1}}
		if terminalEOF.IsZero() {
			if len(output) == 0 {
				fds[1].Events |= unix.POLLIN
			}
			if len(input) != 0 && !reaped {
				fds[1].Events |= unix.POLLOUT
			}
			if fds[1].Events != 0 {
				fds[1].Fd = int32(master)
			}
		}
		if len(output) != 0 {
			fds[2] = unix.PollFd{Fd: 1, Events: unix.POLLOUT}
		}
		timeout := 100
		if reaped && len(output) == 0 {
			timeout = 0
		}
		if _, err := unix.Poll(fds[:], timeout); err != nil {
			if err == unix.EINTR {
				continue
			}
			return code, reaped, err
		}
		if fds[0].Revents&unix.POLLHUP != 0 {
			return 0, reaped, nil
		}
		if fds[0].Revents != 0 {
			n, err := unix.Read(0, inBuf[:])
			switch {
			case transient(err):
			case err != nil:
				return code, reaped, err
			case n == 0:
				return 0, reaped, nil
			case !reaped && terminalEOF.IsZero():
				pending, input, err = frames(master, append(pending, inBuf[:n]...), input)
				if err != nil {
					return code, reaped, err
				}
				if len(input) > 65536 {
					return code, reaped, fmt.Errorf("terminal input is backed up")
				}
			}
		}
		if fds[2].Revents != 0 {
			n, err := unix.Write(1, output)
			if err == nil {
				output = output[n:]
			} else if !transient(err) {
				return code, reaped, err
			}
		}
		if len(output) == 0 && fds[1].Revents&(unix.POLLIN|unix.POLLHUP|unix.POLLERR) != 0 {
			n, err := unix.Read(master, outBuf[:])
			switch {
			case err == unix.EIO || (err == nil && n == 0):
				terminalEOF = time.Now()
			case transient(err):
				if reaped {
					return code, true, nil
				}
			case err != nil:
				return code, reaped, err
			default:
				output = outBuf[:n]
			}
		} else if reaped && len(output) == 0 && fds[1].Events&unix.POLLIN != 0 {
			// A background job can keep the slave open after the terminal command exits.
			return code, true, nil
		}
		if len(input) != 0 && fds[1].Revents&unix.POLLOUT != 0 && terminalEOF.IsZero() {
			n, err := unix.Write(master, input)
			if err == nil {
				input = input[n:]
			} else if err == unix.EIO {
				input = nil
			} else if !transient(err) {
				return code, reaped, err
			}
		}
	}
}

func transient(err error) bool { return err == unix.EINTR || err == unix.EAGAIN }
