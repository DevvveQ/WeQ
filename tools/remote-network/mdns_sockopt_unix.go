//go:build !windows

package main

import (
	"syscall"

	"golang.org/x/sys/unix"
)

func setMDNSSocketOptions(network, address string, raw syscall.RawConn) error {
	var controlErr error
	err := raw.Control(func(fd uintptr) {
		if e := unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_REUSEADDR, 1); e != nil {
			controlErr = e
			return
		}
		// macOS / Linux / BSD 上需与系统 mDNSResponder / Avahi 共用 UDP 5353。
		_ = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_REUSEPORT, 1)
	})
	if err != nil {
		return err
	}
	return controlErr
}
