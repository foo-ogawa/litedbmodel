// A connection the application acquired, and the transactions given it.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"sync/atomic"
)

// AcquiredConnection is a connection the application has taken, to open transactions on ([TransactionOptions].Connection):
// the writer connection a transaction would take ([DBModel.AcquireConnection]), or one of the application's own
// ([ConnectionOf]).
// @implements TX-7, TX-7-2, FR-033
type AcquiredConnection struct {
	exec     *ExecutionContext // whose writer connection it is, nil for one of the application's own
	entry    *scopedConn       // that connection, in the request scope that keeps it
	own      stmtConn
	released atomic.Bool
}

// AcquireConnection takes the writer connection of the default database for the request scope of ctx, so that connections are
// taken in the order of the calls. The scope keeps it: Release leaves it to the end of the scope.
// @implements TX-7-2, REQ-2
func (dbModel) AcquireConnection(ctx context.Context) (*AcquiredConnection, error) {
	return acquireConnection(ctx, "")
}

// AcquireConnection is [DBModel.AcquireConnection] for this database.
// @implements TX-7-2, MDB-1
func (b *DBBase) AcquireConnection(ctx context.Context) (*AcquiredConnection, error) {
	return acquireConnection(ctx, b.name)
}

// ConnectionOf is a connection the application took from its own *sql.DB, which it closes itself.
// @implements TX-7, FR-033
func ConnectionOf(conn *sql.Conn) *AcquiredConnection {
	return &AcquiredConnection{own: txConnection{sqldb: connSQLDB{conn: conn, ctx: context.Background()}}}
}

func acquireConnection(ctx context.Context, db string) (*AcquiredConnection, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return nil, err
	}
	exec := bound.exec.WithConnectionName(db)
	if exec.scope == nil {
		return nil, SqlOutsideScopeError{}
	}
	conn := exec.pinned
	if !exec.InTransaction() { // a transaction holds it already
		taken, release, err := exec.checkoutTxConnection()
		if err != nil {
			return nil, err
		}
		release(false)
		conn = taken
	}
	acquired := &AcquiredConnection{exec: exec}
	if scoped, ok := conn.(scopedTxConnection); ok && !scoped.e.lent { // a lent one goes back to its db after each transaction
		acquired.entry = scoped.e
	}
	return acquired, nil
}

// Release ends the use of the connection, once, however often it is called. With a failure it drops the connection, and what
// follows in the scope runs on another one.
// @implements TX-7-2
func (c *AcquiredConnection) Release(failure error) {
	if !c.released.Swap(true) && failure != nil && c.entry != nil {
		c.exec.scope.drop(c.entry, true)
	}
}

// checkout is the connection for the transaction of ctx given it.
// @implements TX-7
func (c *AcquiredConnection) checkout(ctx *ExecutionContext) (stmtConn, func(poisoned bool), error) {
	switch {
	case c.released.Load():
		return nil, nil, configFailure("transaction: the connection given was released")
	case c.exec != nil && effectiveConnection(c.exec.connection) != effectiveConnection(ctx.connection):
		return nil, nil, configFailure("transaction: the connection given is one of another database")
	case c.exec != nil:
		conn, release, err := ctx.checkoutTxConnection()
		if scoped, ok := conn.(scopedTxConnection); ok && c.entry != nil && scoped.e != c.entry {
			release(false)
			return nil, nil, errGivenBroke
		}
		return conn, release, err
	}
	return c.own, func(bool) {}, nil
}

// errGivenBroke refuses a transaction on a connection that broke: the request has another one by now.
// @implements TX-7
var errGivenBroke = errors.New("transaction(): the connection given broke")

// errOtherConnection refuses, inside a transaction, a connection that is not that of the transaction.
// @implements TX-7-1
var errOtherConnection = errors.New("transaction(): the connection option is a different connection from the enclosing transaction's")
