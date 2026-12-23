package litedbmodel_runtime

import (
	"context"

	"modernc.org/sqlite"
)

// undoneByServer reports that a statement's failure ended the whole transaction open on conn, so that a later statement
// would commit by itself. MySQL does so on a deadlock, and on a lock wait timeout when the server is set to; SQLite on
// an interrupted write, ON CONFLICT ROLLBACK, RAISE(ROLLBACK) and some I/O failures. PostgreSQL does not: it refuses
// what follows ([inFailedTransaction]). Only a failure asks, on the connection itself, so no middleware sees it.
func undoneByServer(conn Connection, err error) bool {
	code := driverCode(err)
	if code == "mysql 1213" {
		return true
	}
	owned, ok := conn.(*ownedConnection)
	if !ok {
		return false
	}
	ctx := context.Background()
	if code == "mysql 1205" {
		var whole int
		err := owned.conn.QueryRowContext(ctx, "SELECT @@innodb_rollback_on_timeout").Scan(&whole)
		return err == nil && whole == 1
	}
	isSqlite := false
	_ = owned.conn.Raw(func(driverConn any) error { _, isSqlite = driverConn.(sqlite.FileControl); return nil })
	if !isSqlite {
		return false
	}
	// The driver does not tell whether a transaction is open. SQLite refuses a BEGIN inside one.
	if _, err := owned.conn.ExecContext(ctx, "BEGIN"); err != nil {
		return false
	}
	_, _ = owned.conn.ExecContext(ctx, "ROLLBACK")
	return true
}
