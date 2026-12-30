//go:build windows

package main

import (
	"syscall"

	"golang.org/x/sys/windows"
)

func setMDNSSocketOptions(network, address string, raw syscall.RawConn) error {
	var controlErr error
	err := raw.Control(func(fd uintptr) {
		if e := windows.SetsockoptInt(windows.Handle(fd), windows.SOL_SOCKET, windows.SO_REUSEADDR, 1); e != nil {
			controlErr = e
		}
	})
	if err != nil {
		return err
	}
	return controlErr
}
