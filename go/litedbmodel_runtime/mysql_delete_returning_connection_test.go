package litedbmodel_runtime

import (
	"context"
	"database/sql/driver"
	"errors"
	"io"
	"strings"
	"testing"
)

// endingConn is a MySQL connection that refuses the statements that start with a key of refused, and, as go-sql-driver
// does, those of a caller that has cancelled.
type endingConn struct {
	log     []string
	refused map[string]error
	onRead  func()
	closed  bool // by the server
}

func (c *endingConn) run(ctx context.Context, query string) error {
	verb, _, _ := strings.Cut(query, " ")
	if err := ctx.Err(); err != nil {
		return err
	}
	c.log = append(c.log, verb)
	return c.refused[verb]
}

func (c *endingConn) ExecContext(ctx context.Context, query string, _ []driver.NamedValue) (driver.Result, error) {
	return oneRow{}, c.run(ctx, query)
}

// oneRow is what a write of one row answers.
type oneRow struct{}

func (oneRow) LastInsertId() (int64, error) { return 0, nil }
func (oneRow) RowsAffected() (int64, error) { return 1, nil }

// endingStmt is a statement prepared on an endingConn.
type endingStmt struct {
	conn  *endingConn
	query string
}

func (s endingStmt) ExecContext(ctx context.Context, _ []driver.NamedValue) (driver.Result, error) {
	return oneRow{}, s.conn.run(ctx, s.query)
}

func (s endingStmt) QueryContext(ctx context.Context, _ []driver.NamedValue) (driver.Rows, error) {
	err := s.conn.run(ctx, s.query)
	if s.conn.onRead != nil {
		s.conn.onRead()
	}
	return &memRows{cols: []string{"id"}, rows: [][]driver.Value{{int64(1)}}}, err
}
func (s endingStmt) Close() error                               { return nil }
func (s endingStmt) NumInput() int                              { return -1 }
func (s endingStmt) Exec([]driver.Value) (driver.Result, error) { return nil, io.EOF }
func (s endingStmt) Query([]driver.Value) (driver.Rows, error)  { return nil, io.EOF }

func (c *endingConn) ResetSession(context.Context) error {
	if c.closed {
		return driver.ErrBadConn
	}
	return nil
}
func (c *endingConn) IsValid() bool                         { return !c.closed }
func (c *endingConn) Prepare(q string) (driver.Stmt, error) { return endingStmt{c, q}, nil }
func (c *endingConn) Close() error                          { return nil }
func (c *endingConn) Begin() (driver.Tx, error)             { return nil, io.EOF }

// A DELETE … RETURNING of the application runs in a transaction of its own when there is none. That one is ended
// whatever becomes of the caller, and a connection on which it could not be ended does not go back to the pool.
// @verifies CRUD-4, TX-4, TX-5
func TestTheConnectionADeleteReturningRanOn(t *testing.T) {
	refused, notEnded := errors.New("the write was refused"), errors.New("not ended")
	for _, c := range []struct {
		name    string
		refused map[string]error
		cancels bool
		fails   error
		log     string
		kept    bool
	}{
		{"goes back after a COMMIT", nil, false, nil, "BEGIN SELECT DELETE COMMIT", true},
		{"goes back after a ROLLBACK", map[string]error{"DELETE": refused}, false, refused, "BEGIN SELECT DELETE ROLLBACK", true},
		{"is rolled back when the caller cancels", nil, true, context.Canceled, "BEGIN SELECT ROLLBACK", true},
		{"is dropped when the ROLLBACK failed", map[string]error{"DELETE": refused, "ROLLBACK": notEnded}, false, refused, "BEGIN SELECT DELETE ROLLBACK", false},
		{"is dropped when the COMMIT failed", map[string]error{"COMMIT": notEnded}, false, notEnded, "BEGIN SELECT DELETE COMMIT", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			base := &endingConn{refused: c.refused}
			if c.cancels {
				base.onRead = cancel
			}
			conn := &scpMysqlConn{base: base}
			_, err := conn.QueryContext(ctx, "DELETE FROM t WHERE id = ? RETURNING id", []driver.NamedValue{{Ordinal: 1, Value: int64(1)}})
			if !errors.Is(err, c.fails) {
				t.Fatalf("err = %v, want %v", err, c.fails)
			}
			if got := strings.Join(base.log, " "); got != c.log {
				t.Fatalf("ran %s, want %s", got, c.log)
			}
			if conn.IsValid() != c.kept {
				t.Fatalf("goes back to the pool: %v, want %v", conn.IsValid(), c.kept)
			}
		})
	}
	closed := &scpMysqlConn{base: &endingConn{closed: true}}
	if err := closed.ResetSession(context.Background()); !errors.Is(err, driver.ErrBadConn) || closed.IsValid() {
		t.Fatalf("a connection the server closed is taken from the pool: %v", err)
	}
}
