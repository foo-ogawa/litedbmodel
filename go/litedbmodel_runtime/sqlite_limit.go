// The queryTimeout of a SQLite connection: the server of PostgreSQL and MySQL stops a statement over it, and here the
// library does.

package litedbmodel_runtime

import (
	"context"
	"database/sql/driver"
	"fmt"
	"io"
	"slices"
	"time"
)

// limitedConn interrupts a statement after limit: modernc stops a write and a read up to its first row, and the limit is
// checked between the rows after it. Transaction control has no limit.
// @implements TX-6-1
type limitedConn struct {
	sqliteConn
	limit time.Duration
}

// statementLimit is the limit of one statement.
type statementLimit struct {
	conn        *limitedConn
	parent, ctx context.Context //nolint:containedctx // one statement
	cancel      context.CancelFunc
	at          time.Time
}

// @implements TX-6-1
func (c *limitedConn) start(ctx context.Context, query string) (statementLimit, bool) {
	if slices.Contains([]string{"begin", "commit", "rollback", "savepoint", "release", "end"}, leadingVerb(query)) {
		return statementLimit{}, false
	}
	at := time.Now().Add(c.limit)
	child, cancel := context.WithDeadline(ctx, at)
	return statementLimit{conn: c, parent: ctx, ctx: child, cancel: cancel, at: at}, true
}

// failure is err, or the failure of the limit when the statement was stopped by it.
// @implements TX-6-1
func (l statementLimit) failure(err error) error {
	if err == nil || l.parent.Err() != nil || time.Now().Before(l.at) {
		return err
	}
	// The flag of the interrupt stays until another statement starts, and database/sql would close the connection for it.
	_, _ = l.conn.sqliteConn.ExecContext(context.Background(), "SELECT 1", nil)
	return fmt.Errorf("litedbmodel: the statement ran past queryTimeout (%v): %w", l.conn.limit, err)
}

// @implements TX-6-1
func (l statementLimit) exec(run func(context.Context) (driver.Result, error)) (driver.Result, error) {
	defer l.cancel()
	result, err := run(l.ctx)
	return result, l.failure(err)
}

// @implements TX-6-1
func (l statementLimit) query(run func(context.Context) (driver.Rows, error)) (driver.Rows, error) {
	rows, err := run(l.ctx)
	if err != nil {
		l.cancel()
		return nil, l.failure(err)
	}
	return &limitedRows{sqliteRows: rows.(sqliteRows), limit: l}, nil
}

// @implements TX-6-1
func (c *limitedConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	l, limited := c.start(ctx, query)
	if !limited {
		return c.sqliteConn.ExecContext(ctx, query, args)
	}
	return l.exec(func(ctx context.Context) (driver.Result, error) { return c.sqliteConn.ExecContext(ctx, query, args) })
}

// @implements TX-6-1
func (c *limitedConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	l, limited := c.start(ctx, query)
	if !limited {
		return c.sqliteConn.QueryContext(ctx, query, args)
	}
	return l.query(func(ctx context.Context) (driver.Rows, error) { return c.sqliteConn.QueryContext(ctx, query, args) })
}

// @implements TX-6-1
func (c *limitedConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	stmt, err := c.sqliteConn.PrepareContext(ctx, query)
	if err != nil {
		return nil, err
	}
	return &limitedStmt{sqliteStmt: stmt.(sqliteStmt), conn: c, sql: query}, nil
}

// @implements TX-6-1
func (c *limitedConn) Prepare(query string) (driver.Stmt, error) {
	return c.PrepareContext(context.Background(), query)
}

type limitedStmt struct {
	sqliteStmt
	conn *limitedConn
	sql  string
}

// @implements TX-6-1
func (s *limitedStmt) ExecContext(ctx context.Context, args []driver.NamedValue) (driver.Result, error) {
	l, limited := s.conn.start(ctx, s.sql)
	if !limited {
		return s.sqliteStmt.ExecContext(ctx, args)
	}
	return l.exec(func(ctx context.Context) (driver.Result, error) { return s.sqliteStmt.ExecContext(ctx, args) })
}

// @implements TX-6-1
func (s *limitedStmt) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	l, limited := s.conn.start(ctx, s.sql)
	if !limited {
		return s.sqliteStmt.QueryContext(ctx, args)
	}
	return l.query(func(ctx context.Context) (driver.Rows, error) { return s.sqliteStmt.QueryContext(ctx, args) })
}

type limitedRows struct {
	sqliteRows
	limit statementLimit
}

// @implements TX-6-1
func (r *limitedRows) Next(dest []driver.Value) error {
	err := r.sqliteRows.Next(dest)
	if (err == nil || err == io.EOF) && !time.Now().Before(r.limit.at) && r.limit.parent.Err() == nil {
		return fmt.Errorf("litedbmodel: the statement ran past queryTimeout (%v)", r.limit.conn.limit)
	}
	return err
}

// @implements TX-6-1
func (r *limitedRows) Close() error {
	defer r.limit.cancel()
	return r.sqliteRows.Close()
}
