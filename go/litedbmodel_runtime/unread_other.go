//go:build !unix

package litedbmodel_runtime

import "net"

// hasUnread is not answered on this system: a connection is pinged once it was unused for a second.
// @implements CONF-11, TX-8
func hasUnread(net.Conn) bool { return false }
