package pty

import (
	"os"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

func Run(args []string) int {
	return run(args, openPTY)
}

func openPTY() (int, *os.File, error) {
	fd, err := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return -1, nil, err
	}
	slave, err := openSlave(fd)
	if err != nil {
		unix.Close(fd)
		return -1, nil, err
	}
	return fd, slave, nil
}

func openSlave(fd int) (*os.File, error) {
	for _, req := range []uint{unix.TIOCPTYGRANT, unix.TIOCPTYUNLK} {
		if err := unix.IoctlSetInt(fd, req, 0); err != nil {
			return nil, err
		}
	}
	// TIOCPTYGNAME writes a 128-byte C string; x/sys has no wrapper for it.
	var name [128]byte
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), unix.TIOCPTYGNAME, uintptr(unsafe.Pointer(&name[0]))); errno != 0 {
		return nil, errno
	}
	return os.OpenFile(unix.ByteSliceToString(name[:]), os.O_RDWR|unix.O_NOCTTY, 0)
}
