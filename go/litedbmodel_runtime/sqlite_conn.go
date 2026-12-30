// The connections of a SQLite database the runtime opens: they keep the statements they prepared, as those of pgx and
// [scpMysqlConn] do.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"strings"
	"time"

	"modernc.org/sqlite"
)

// openSqliteDB opens the database of dsn. Its statements are interrupted after limit ([limitedConn]) unless that is 0.
// @implements PERF-1, TX-6-1
func openSqliteDB(dsn string, limit time.Duration) (*sql.DB, error) {
	plain, err := sql.Open("sqlite", "")
	if err != nil {
		return nil, err
	}
	defer func() { _ = plain.Close() }()
	return sql.OpenDB(sqliteConnector{dsn: dsn, driver: plain.Driver(), limit: limit}), nil
}

// @implements PERF-1, TX-6-1
type sqliteConnector struct {
	dsn    string
	driver driver.Driver
	limit  time.Duration
}

// @implements PERF-1, TX-6-1
func (c sqliteConnector) Connect(context.Context) (driver.Conn, error) {
	conn, err := c.driver.Open(c.dsn)
	if err != nil {
		return nil, err
	}
	kept := &keepingConn{sqliteConn: conn.(sqliteConn), sqliteFeatures: conn.(sqliteFeatures)}
	if c.limit > 0 {
		kept.sqliteConn = &limitedConn{sqliteConn: kept.sqliteConn, limit: c.limit}
	}
	return kept, nil
}

// Driver is that of modernc: the runtime tells a SQLite database by it.
// @implements PERF-1, TX-6-1
func (c sqliteConnector) Driver() driver.Driver { return c.driver }

// sqliteConn, sqliteStmt and sqliteRows are what database/sql uses of a modernc connection, statement and result, and
// sqliteFeatures what an application asks a connection for by (*sql.Conn).Raw.
type sqliteConn interface {
	driver.Conn
	driver.ConnBeginTx
	driver.ConnPrepareContext
	driver.ExecerContext
	driver.QueryerContext
	driver.Pinger
	driver.SessionResetter
	driver.Validator
}

type sqliteStmt interface {
	driver.Stmt
	driver.StmtExecContext
	driver.StmtQueryContext
}

type sqliteRows interface {
	driver.Rows
	driver.RowsColumnTypeDatabaseTypeName
	driver.RowsColumnTypeLength
	driver.RowsColumnTypeNullable
	driver.RowsColumnTypePrecisionScale
	driver.RowsColumnTypeScanType
}

type sqliteFeatures interface {
	sqlite.FileControl // the runtime tells a connection of SQLite by it ([undoneByServer])
	sqlite.HookRegisterer
	ColumnInfo(query string) ([]sqlite.ColumnInfo, error)
	Deserialize(buf []byte) error
	IsReadOnly(schema string) (bool, error)
	NewBackup(dstURI string) (*sqlite.Backup, error)
	NewRestore(srcURI string) (*sqlite.Backup, error)
	Serialize() ([]byte, error)
}

// keepingConn runs a read or a write on the statement it prepared for the same SQL before. SQLite compiles the statement
// again by itself when a table changed.
// @implements PERF-1
type keepingConn struct {
	sqliteConn
	sqliteFeatures
	kept keptStmts
}

// @implements PERF-1
func (c *keepingConn) Close() error {
	c.kept.close()
	return c.sqliteConn.Close()
}

// stmt is the statement query runs on, nil when query is not one to keep: a PRAGMA may act while it is compiled, and of a
// text that may have several statements each is compiled when it runs.
// @implements PERF-1
func (c *keepingConn) stmt(ctx context.Context, query string) (*keptStmt, error) {
	if !c.kept.has(query) {
		switch leadingVerb(query) {
		case "select", "with", "values", "insert", "replace", "update", "delete":
		default:
			return nil, nil
		}
		if strings.Contains(query, ";") {
			return nil, nil
		}
	}
	return c.kept.of(query, func() (driver.Stmt, error) { return c.PrepareContext(ctx, query) })
}

// @implements PERF-1
func (c *keepingConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	st, err := c.stmt(ctx, query)
	if err != nil {
		return nil, err
	}
	if st == nil {
		return c.sqliteConn.ExecContext(ctx, query, args)
	}
	result, err := st.Stmt.(sqliteStmt).ExecContext(ctx, args)
	if e := st.free(); err == nil {
		err = e
	}
	return result, err
}

// @implements PERF-1
func (c *keepingConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	st, err := c.stmt(ctx, query)
	if err != nil {
		return nil, err
	}
	if st == nil {
		return c.sqliteConn.QueryContext(ctx, query, args)
	}
	rows, err := st.Stmt.(sqliteStmt).QueryContext(ctx, args)
	if err != nil {
		_ = st.free()
		return nil, err
	}
	return &keptRows{sqliteRows: rows.(sqliteRows), of: st}, nil
}

// keptRows is a result of a kept statement, which is free for another run once the result is closed.
// @implements PERF-1
type keptRows struct {
	sqliteRows
	of *keptStmt
}

// @implements PERF-1
func (r *keptRows) Close() error {
	err := r.sqliteRows.Close()
	if e := r.of.free(); err == nil {
		err = e
	}
	return err
}
