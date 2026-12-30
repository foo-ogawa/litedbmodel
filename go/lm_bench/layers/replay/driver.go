package replay

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"io"
	"strings"
	"time"
)

// answer is what the driver gives for a statement, in the Go types pgx gives.
// @implements BENCH-2
type answer struct {
	columns, types []string
	rows           [][]driver.Value
	affected       int64
}

// @implements BENCH-2
var answers = map[string]*answer{"BEGIN": {}, "COMMIT": {}}

// @implements BENCH-2
func init() {
	for _, op := range operations {
		for _, s := range op.Statements {
			a := &answer{affected: s.Affected}
			for _, c := range s.Columns {
				a.columns, a.types = append(a.columns, c.Name), append(a.types, strings.ToUpper(c.Type))
			}
			for _, row := range s.Rows {
				values := make([]driver.Value, len(row))
				for j, v := range row {
					values[j] = v
					if n, ok := v.(float64); ok {
						values[j] = int64(n)
					} else if s.Columns[j].Type == "timestamp" {
						at, err := time.Parse(time.DateTime, v.(string))
						if err != nil {
							panic(err)
						}
						values[j] = at
					}
				}
				a.rows = append(a.rows, values)
			}
			answers[s.Text], answers[s.Dollar] = a, a
		}
	}
	sql.Register("replay", connector{})
}

// OpenDB is a pool whose connections answer from memory.
// @implements BENCH-2
func OpenDB() *sql.DB { return sql.OpenDB(connector{}) }

// @implements BENCH-2
type connector struct{}

// @implements BENCH-2
func (connector) Open(string) (driver.Conn, error) { return conn{}, nil }

// @implements BENCH-2
func (connector) Connect(context.Context) (driver.Conn, error) { return conn{}, nil }

// @implements BENCH-2
func (connector) Driver() driver.Driver { return connector{} }

// @implements BENCH-2
type conn struct{}

// @implements BENCH-2
func (conn) Prepare(string) (driver.Stmt, error) { return nil, driver.ErrSkip }

// @implements BENCH-2
func (conn) Close() error { return nil }

// @implements BENCH-2
func (conn) Begin() (driver.Tx, error) { return conn{}, nil }

// @implements BENCH-2
func (conn) BeginTx(context.Context, driver.TxOptions) (driver.Tx, error) { return conn{}, nil }

// @implements BENCH-2
func (conn) Commit() error { return nil }

// @implements BENCH-2
func (conn) Rollback() error { return nil }

// CheckNamedValue takes every type, as pgx does: a slice is a PostgreSQL array.
// @implements BENCH-2
func (conn) CheckNamedValue(*driver.NamedValue) error { return nil }

// @implements BENCH-2
func answerTo(query string, args []driver.NamedValue) (*answer, error) {
	a, ok := answers[query]
	if !ok {
		return nil, fmt.Errorf("no answer is held for: %s", query)
	}
	if len(args) > 0 {
		Sent = args
	}
	return a, nil
}

// @implements BENCH-2
func (conn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	a, err := answerTo(query, args)
	return &rows{answer: a}, err
}

// @implements BENCH-2
func (conn) ExecContext(_ context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	a, err := answerTo(query, args)
	if err != nil {
		return nil, err
	}
	return driver.RowsAffected(a.affected), nil
}

// OpenMysql is [OpenDB] of MySQL, whose writes give an insert id.
// @implements BENCH-2
func OpenMysql() *sql.DB { return sql.OpenDB(mysqlConnector{}) }

// @implements BENCH-2
type mysqlConnector struct{ connector }

// @implements BENCH-2
func (mysqlConnector) Connect(context.Context) (driver.Conn, error) { return mysqlConn{}, nil }

// @implements BENCH-2
type mysqlConn struct{ conn }

// @implements BENCH-2
func (c mysqlConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	r, err := c.conn.ExecContext(ctx, query, args)
	return mysqlResult{r}, err
}

// @implements BENCH-2
type mysqlResult struct{ driver.Result }

// @implements BENCH-2
func (mysqlResult) LastInsertId() (int64, error) { return insertID, nil }

// @implements BENCH-2
type rows struct {
	*answer
	at int
}

// @implements BENCH-2
func (r *rows) Columns() []string { return r.columns }

// @implements BENCH-2
func (r *rows) ColumnTypeDatabaseTypeName(i int) string { return r.types[i] }

// @implements BENCH-2
func (r *rows) Close() error { return nil }

// @implements BENCH-2
func (r *rows) Next(dest []driver.Value) error {
	if r.at == len(r.rows) {
		return io.EOF
	}
	copy(dest, r.rows[r.at])
	r.at++
	return nil
}
