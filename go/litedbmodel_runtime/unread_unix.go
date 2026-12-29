//go:build unix

package litedbmodel_runtime

import (
	"net"
	"syscall"
)

// hasUnread reports whether something waits to be read from `conn`, its end included. It asks the system alone, and sends
// nothing.
// @implements CONF-11, TX-8
func hasUnread(conn net.Conn) bool {
	if over, ok := conn.(interface{ NetConn() net.Conn }); ok {
		conn = over.NetConn()
	}
	socket, ok := conn.(syscall.Conn)
	if !ok {
		return false
	}
	raw, err := socket.SyscallConn()
	if err != nil {
		return true
	}
	unread := true
	_ = raw.Read(func(fd uintptr) bool {
		var next [1]byte
		_, _, err := syscall.Recvfrom(int(fd), next[:], syscall.MSG_PEEK)
		unread = err != syscall.EAGAIN
		return true
	})
	return unread
}
