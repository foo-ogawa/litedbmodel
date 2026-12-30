// litedbmodel v2 SCP — live PostgreSQL / MySQL driver wiring (Go, WS7g #36).
//
// The Go runtime already executes through the standard database/sql surface (SQLDB / txDatabase), so a
// real Postgres (pgx stdlib) and MySQL (go-sql-driver) connection plug into the SAME seam the
// SQLite conformance uses — the runtime is UNCHANGED. This file only supplies the connection
// openers plus the ONE dialect divergence a raw MySQL driver can't absorb:
//
//   - Postgres: pgx's database/sql driver natively binds `$N` (exactly what a `postgres`-tagged
//     bundle renders) and supports RETURNING — nothing to adapt.
//   - MySQL: go-sql-driver binds `?` natively (what a `mysql`-tagged bundle renders), but MySQL
//     8.0 has NO `RETURNING`. A write that yields the primary keys of its rows runs as the keys the statement's
//     producer made for it say ([mysqlKeys], src/scp/makesql/mysql-returning.ts): the reads beside the write and the
//     insert id, on the connection of its transaction, whichever driver opened it ([mysqlReturning]). The THIN
//     wrapping database/sql driver this file registers (`mysql-scp`) also reads the keys of the application's own
//     `DELETE … RETURNING` ([deleteReturning]) from its text.

package litedbmodel_runtime

// @implements CONF-1
import (
	"bytes"
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"

	gomysql "github.com/go-sql-driver/mysql"
	_ "github.com/jackc/pgx/v5/stdlib" // registers the "pgx" database/sql driver

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// defaultPoolSize aligns the *sql.DB pool ceiling with the read plan's default concurrency (spec).
// The bc Go RunPlan fans out the independent sibling relations of a stage onto goroutines bounded by
// plan.Concurrency (default 16), each running through the SQLDB seam; sizing the pool to match lets
// all those concurrent siblings hold a real connection at once without queueing (#40). The write-tx
// runs on ONE connection (a single *sql.Tx), so the pool ceiling never affects write serialization.
// @implements CONF-8
const defaultPoolSize = 16

// OpenPostgres opens a live Postgres via the pgx stdlib database/sql driver ($N native, RETURNING
// native). dsn e.g. "postgres://user:pass@host:port/db?sslmode=disable". The pool is sized to the
// default plan concurrency so parallel read-relation dispatch (bc#23) has connections to spend.
// @implements CONF-1
func OpenPostgres(dsn string) (*sql.DB, error) {
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(defaultPoolSize)
	if err := db.Ping(); err != nil {
		return nil, err
	}
	return db, nil
}

// OpenMysql opens a live MySQL via the "mysql-scp" driver. dsn e.g.
// "user:pass@tcp(host:port)/db?multiStatements=false". Pool sized to the default plan concurrency.
// @implements CONF-1, CRUD-4
func OpenMysql(dsn string) (*sql.DB, error) {
	registerMysqlScp()
	db, err := sql.Open("mysql-scp", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(defaultPoolSize)
	if err := db.Ping(); err != nil {
		return nil, err
	}
	return db, nil
}

// ── The MySQL driver wrapper ───────────────────────────────

// @implements CONF-1
var mysqlScpOnce sync.Once

// @implements CRUD-4
func registerMysqlScp() {
	mysqlScpOnce.Do(func() {
		sql.Register("mysql-scp", scpMysqlDriver{})
	})
}

// scpMysqlDriver is the "mysql-scp" driver: go-sql-driver/mysql with every connection wrapped in
// [scpMysqlConn]. It is a driver.DriverContext, so database/sql connects through [scpMysqlConnector]
// with the caller's context — a checkout deadline then bounds the MySQL handshake, which the
// driver's `timeout` (the dial only) does not.
// @implements CRUD-4, CONF-8
type scpMysqlDriver struct{}

// Open is the driver.Driver entry: it connects through the same connector, without a deadline.
// @implements CRUD-4, CONF-8
func (d scpMysqlDriver) Open(name string) (driver.Conn, error) {
	c, err := d.OpenConnector(name)
	if err != nil {
		return nil, err
	}
	return c.Connect(context.Background())
}

// OpenConnector parses the DSN once and returns the connector database/sql connects through.
// @implements CRUD-4, CONF-8
func (d scpMysqlDriver) OpenConnector(name string) (driver.Connector, error) {
	cfg, err := gomysql.ParseDSN(name)
	if err != nil {
		return nil, err
	}
	// A clientFoundRows the DSN names is the user's; every other connection value is the shared default.
	lower := strings.ToLower(name)
	applyMysqlConnectionValues(cfg, 0, strings.Contains(lower, "clientfoundrows="))
	return newScpMysqlConnector(cfg)
}

// newScpMysqlConnector is the one constructor of a "mysql-scp" connector: from a DSN
// ([scpMysqlDriver.OpenConnector]) or from a config the pool factory builds ([mysqlConfig]). Both give
// cfg its connection values through [applyMysqlConnectionValues] first.
// @implements CRUD-4, CONF-8
func newScpMysqlConnector(cfg *gomysql.Config) (driver.Connector, error) {
	base, err := gomysql.NewConnector(cfg)
	if err != nil {
		return nil, err
	}
	return scpMysqlConnector{base: base}, nil
}

// scpMysqlConnector connects with go-sql-driver's connector under the caller's context and wraps the
// connection in [scpMysqlConn].
// @implements CRUD-4, CONF-8
type scpMysqlConnector struct {
	base driver.Connector
}

// @implements CRUD-4, CONF-8
func (c scpMysqlConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.base.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return &scpMysqlConn{base: conn}, nil
}

// @implements CRUD-4, CONF-8
func (c scpMysqlConnector) Driver() driver.Driver { return scpMysqlDriver{} }

// scpMysqlConn wraps a go-sql-driver connection, running the application's own DELETE … RETURNING. It forwards every
// other driver capability to the base connection.
// @implements CRUD-4, PERF-1
type scpMysqlConn struct {
	base driver.Conn
	// inTx: a transaction is open on this connection. go-sql-driver keeps the server's status flags to
	// itself, so it is tracked where every transaction boundary of this connection passes: [BeginTx] /
	// the wrapped [scpMysqlTx], and the BEGIN / COMMIT / ROLLBACK the runtime's tx boundary issues
	// through [scpMysqlConn.ExecContext] (exec_context.go withTransactionDecidedIsolated). Only the
	// application's own DELETE … RETURNING reads it ([scpMysqlConn.atomically]).
	inTx bool
	// unended: the COMMIT / ROLLBACK of the transaction of [scpMysqlConn.atomically] failed, and it may still be open.
	unended bool
	// go-sql-driver prepares, runs and closes a statement with parameters each time: three commands, where one runs a
	// prepared statement.
	kept keptStmts
}

// @implements CRUD-4
func (c *scpMysqlConn) Prepare(query string) (driver.Stmt, error) { return c.base.Prepare(query) }

// @implements CRUD-4
func (c *scpMysqlConn) Close() error { return c.base.Close() }

// ResetSession is what database/sql calls before it hands out a pooled connection: go-sql-driver answers ErrBadConn for
// one the server has closed, and the pool opens another.
// @implements CRUD-4, TX-5
func (c *scpMysqlConn) ResetSession(ctx context.Context) error {
	if r, ok := c.base.(driver.SessionResetter); ok {
		return r.ResetSession(ctx)
	}
	return nil
}

// IsValid is what database/sql asks before it takes a connection back into the pool.
// @implements CRUD-4, TX-4
func (c *scpMysqlConn) IsValid() bool {
	v, ok := c.base.(driver.Validator)
	return !c.unended && (!ok || v.IsValid())
}

// @implements CRUD-4
func (c *scpMysqlConn) Begin() (driver.Tx, error) {
	return c.BeginTx(context.Background(), driver.TxOptions{})
}

// @implements CRUD-4
func (c *scpMysqlConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	var tx driver.Tx
	var err error
	if b, ok := c.base.(driver.ConnBeginTx); ok {
		tx, err = b.BeginTx(ctx, opts)
	} else {
		tx, err = c.base.Begin() //nolint:staticcheck
	}
	if err != nil {
		return nil, err
	}
	c.inTx = true
	return &scpMysqlTx{base: tx, conn: c}, nil
}

// scpMysqlTx clears the connection's [scpMysqlConn.inTx] when the transaction ends.
// @implements CRUD-4
type scpMysqlTx struct {
	base driver.Tx
	conn *scpMysqlConn
}

// @implements CRUD-4
func (t *scpMysqlTx) Commit() error {
	t.conn.inTx = false
	return t.base.Commit()
}

// @implements CRUD-4
func (t *scpMysqlTx) Rollback() error {
	t.conn.inTx = false
	return t.base.Rollback()
}

// txControlEffect says what a tx-control statement leaves on its connection: +1 a transaction open (BEGIN, START
// TRANSACTION, a COMMIT / ROLLBACK AND CHAIN), -1 none (COMMIT [WORK] [AND NO CHAIN], the same of ROLLBACK), 0 as it
// was (a ROLLBACK to a savepoint, a SET, a SAVEPOINT). A form of COMMIT / ROLLBACK not named here leaves it as it was,
// so a transaction open before it is seen open after it.
// @implements CRUD-4
func txControlEffect(query string) int {
	words := strings.Fields(strings.ToUpper(strings.TrimSuffix(strings.TrimSpace(query), ";")))
	if len(words) == 0 {
		return 0
	}
	switch first, rest := words[0], words[1:]; {
	case first == "BEGIN" || first == "START" && len(rest) > 0 && rest[0] == "TRANSACTION":
		return 1
	case first == "COMMIT" || first == "ROLLBACK":
		if len(rest) > 0 && rest[0] == "WORK" {
			rest = rest[1:]
		}
		switch strings.Join(rest, " ") {
		case "", "AND NO CHAIN":
			return -1
		case "AND CHAIN":
			return 1
		}
	}
	return 0
}

// atomically runs the read and the write of the application's own DELETE … RETURNING as ONE unit: inside the
// connection's open transaction, or in their own BEGIN … COMMIT (ROLLBACK when a step fails, so its write does not
// survive). The steps return MATERIALIZED rows: a live cursor would block the COMMIT on this connection. A caller that
// cancels does not stop the end of the transaction: the ROLLBACK runs, and the pool drops a connection it failed on.
// @implements CRUD-4, TX-4
func (c *scpMysqlConn) atomically(ctx context.Context, steps func() (*memRows, error)) (*memRows, error) {
	if c.inTx {
		return steps()
	}
	if _, err := c.ExecContext(ctx, "BEGIN", nil); err != nil {
		return nil, err
	}
	end := func(sql string) error {
		_, err := c.ExecContext(context.WithoutCancel(ctx), sql, nil)
		c.unended = err != nil
		return err
	}
	rows, err := steps()
	if err == nil {
		err = ctx.Err() // cancelled before the COMMIT: nothing is written, and the caller is told so
	}
	if err != nil {
		_ = end("ROLLBACK")
		return nil, err
	}
	if err := end("COMMIT"); err != nil {
		return nil, err
	}
	return rows, nil
}

// QueryContext runs the application's own DELETE … RETURNING ([deleteReturning]) as its keys say ([keysBefore]), in one
// transaction, and forwards every other query to the base driver as it is written.
// @implements CRUD-4, CRUD-4-1, PERF-1
func (c *scpMysqlConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	if write, keys := deleteReturning(query, args); keys != nil {
		return c.atomically(ctx, func() (*memRows, error) {
			s := &driverKeyStatements{c: c, ctx: ctx}
			rows, err := keysBefore[[]driver.Value](s, write, keys.before.args, keys) // the read binds the write's params
			if err != nil {
				return nil, err
			}
			return &memRows{cols: s.cols, rows: rows}, nil
		})
	}
	if q, ok := c.base.(driver.QueryerContext); ok {
		rows, err := q.QueryContext(ctx, query, args)
		if err == driver.ErrSkip {
			return c.queryViaStmt(ctx, query, args)
		}
		return rows, err
	}
	return c.queryViaStmt(ctx, query, args)
}

// keyStatements is the one statement surface a write with the keys of its rows runs on (pool-executor.ts MysqlQueryLike):
// the connection a generated write is given ([sqlKeyStatements]), and this runtime's MySQL connection for the
// application's own DELETE … RETURNING ([driverKeyStatements]). R is a row a read gives.
// @implements CRUD-4-1
type keyStatements[R any] interface {
	// read runs a read of keys and gives its rows.
	read(sql string, args []any) ([]R, error)
	// write runs the write and gives its insert id and the number of rows it wrote.
	write(sql string, args []any) (insertID, affected int64, err error)
}

// keysBefore runs the write `sql` whose keys are read, and their rows locked, before it (keys.before): the rows read are
// the answer; when there is none, the write is not run.
// @implements CRUD-4-1
func keysBefore[R any](s keyStatements[R], sql string, args []any, keys *mysqlKeys) ([]R, error) {
	rows, err := s.read(keys.before.sql, keys.before.args)
	if err != nil || len(rows) == 0 {
		return rows, err
	}
	_, affected, err := s.write(sql, args)
	if err != nil {
		return nil, err
	}
	return checkedKeys(keys, rows, affected, sql)
}

// checkedKeys is rows, unless the write must write as many rows as were read (keys.counted) and wrote `affected`.
// @implements CRUD-4-1
func checkedKeys[R any](keys *mysqlKeys, rows []R, affected int64, sql string) ([]R, error) {
	if keys.counted && int64(len(rows)) != affected {
		return nil, mapSqliteError(fmt.Errorf("MySQL: the write wrote %d row(s), and %d key(s) were read: '%s…'", affected, len(rows), sql[:min(len(sql), 60)]))
	}
	return rows, nil
}

// mysqlReturning runs the write `sql` on db and returns the primary keys of the rows it wrote as the plan of spec says
// (pool-executor.ts mysqlReturning). db is the connection of the write's transaction — a *sql.Tx the application gives,
// or the *sql.Conn a transaction holds — so its reads run beside it; it begins no transaction of its own: a generated
// write runs only inside one ([checkWrite]). Nothing to read and no insert id column: one row of no column, that a row
// was written.
// @implements CRUD-4-1, CRUD-3
func mysqlReturning(db SQLDB, sql string, args []any, spec *readSpec) ([]wire.WireValue, error) {
	keys := spec.returning
	s := sqlKeyStatements{db: db, scan: spec.scan()}
	if keys.before != nil {
		return keysBefore[wire.WireValue](s, sql, args, keys)
	}
	if keys.anchorSQL != "" {
		if _, err := s.read(keys.anchorSQL, nil); err != nil {
			return nil, err
		}
	}
	// insert writes the records `of` says ([mysqlKeys.duplicates]); nil: a duplicate key, and nothing is written.
	insert := func(of ...any) ([]wire.WireValue, error) {
		id, affected, err := s.write(sql, withArgs(args, of))
		if err != nil {
			var dup *gomysql.MySQLError
			if keys.skipsDuplicate && errors.As(err, &dup) && dup.Number == mysqlErDupEntry {
				return nil, nil // Only the statement is rolled back.
			}
			return nil, err
		}
		if keys.duplicates != nil && affected == 0 {
			return []wire.WireValue{}, nil // It left out every record.
		}
		if keys.after != nil {
			bound := []any{id}
			if keys.anchorSQL == "" {
				bound = withArgs(keys.after.args, of)
			}
			rows, err := s.read(keys.after.sql, bound)
			if err != nil {
				return nil, err
			}
			return checkedKeys(keys, rows, affected, sql)
		}
		if keys.idColumn == "" {
			return []wire.WireValue{wire.WireRowOf(nil)}, nil
		}
		return []wire.WireValue{wire.WireRowOf([]wire.WireField{{Key: keys.idColumn, Val: wire.WireInt(id)}})}, nil
	}
	out := []wire.WireValue{}
	if keys.duplicates == nil {
		rows, err := insert()
		if err != nil || rows != nil {
			return rows, err
		}
		return out, nil
	}
	rows, err := insert(int64(1), int64(math.MaxUint32), "[]")
	if err != nil || rows != nil {
		return rows, err
	}
	found, leftOut, err := duplicatesOf(s, args[0], keys.duplicates.sql)
	if err != nil {
		return nil, err
	}
	if len(leftOut) > 0 {
		if rows, err = insert(int64(1), int64(math.MaxUint32), numberList(leftOut)); err != nil || rows != nil {
			return rows, err
		}
	}
	// One is a duplicate by an index that was left out, or of a row written meanwhile.
	without := numberList(found)
	length, err := s.read("SELECT JSON_LENGTH(?)", args[:1])
	if err != nil {
		return nil, err
	}
	n, ok := length[0].Entries[0].Val.ReadInt()
	if !ok {
		return nil, fmt.Errorf("MySQL: JSON_LENGTH gave %v", length[0].Entries[0].Val)
	}
	var left [][2]int64
	halve := func(first, last int64) {
		if middle := (first + last) / 2; first < last {
			left = append(left, [2]int64{middle + 1, last}, [2]int64{first, middle})
		}
	}
	halve(1, n)
	for len(left) > 0 {
		first, last := left[len(left)-1][0], left[len(left)-1][1]
		left = left[:len(left)-1]
		rows, err := insert(first, last, without)
		if err != nil {
			return nil, err
		}
		if rows != nil {
			out = append(out, rows...)
		} else {
			halve(first, last)
		}
	}
	return out, nil
}

// duplicatesOf is the numbers of the records of list, the JSON the write takes, that have the key of a row (found), and of
// those with a record before them that is not left out (leftOut). ask is [mysqlKeys.duplicates].
// @implements CRUD-5-1
func duplicatesOf(s sqlKeyStatements, list any, ask string) (found, leftOut []int64, err error) {
	asked, err := s.read(ask, nil)
	if err != nil {
		return nil, nil, err
	}
	statement, ok := asked[0].Entries[0].Val.ReadString()
	if !ok {
		return nil, nil, nil
	}
	rows, err := s.read(writeScales(statement, []any{list}), []any{list})
	if err != nil {
		return nil, nil, err
	}
	taken := map[string]bool{}
	for i := range rows {
		n, _ := rows[i].Get("n").ReadInt()
		is, _ := rows[i].Get("found").ReadInt()
		text, _ := rows[i].Get("keys").ReadString()
		keys := strings.Split(text, ",")
		if is == 1 {
			found = append(found, n)
		}
		if is == 1 || slices.ContainsFunc(keys, func(k string) bool { return taken[k] }) {
			leftOut = append(leftOut, n)
			continue
		}
		for _, k := range keys {
			taken[k] = true
		}
	}
	return found, leftOut, nil
}

// numberList is numbers as a JSON list.
// @implements CRUD-5-1
func numberList(numbers []int64) string {
	out := []byte{'['}
	for i, n := range numbers {
		if i > 0 {
			out = append(out, ',')
		}
		out = strconv.AppendInt(out, n, 10)
	}
	return string(append(out, ']'))
}

// withArgs is args with `more` after them.
// @implements CRUD-4-1
func withArgs(args, more []any) []any {
	return append(args[:len(args):len(args)], more...)
}

// sqlKeyStatements is [keyStatements] on the connection a generated write is given ([queryWith], [execWrite]); its
// reads are read by scan, which reads the passthrough columns of the write ([readSpec.scan]).
// @implements CRUD-4-1
type sqlKeyStatements struct {
	db   SQLDB
	scan func(*sql.Rows, bool) ([]wire.WireValue, error)
}

// @implements CRUD-4-1
func (s sqlKeyStatements) read(sql string, args []any) ([]wire.WireValue, error) {
	return queryWith(s.db, sql, args, s.scan)
}

// @implements CRUD-4-1
func (s sqlKeyStatements) write(sql string, args []any) (int64, int64, error) {
	affected, id, err := execWrite(s.db, sql, args)
	return id, affected, err
}

// driverKeyStatements is [keyStatements] on this runtime's MySQL connection, for the application's own DELETE …
// RETURNING; cols are the columns of the rows it read last.
// @implements CRUD-4-1
type driverKeyStatements struct {
	c    *scpMysqlConn
	ctx  context.Context //nolint:containedctx // the context of the one driver call it runs in
	cols []string
}

// @implements CRUD-4-1
func (s *driverKeyStatements) read(sql string, args []any) ([][]driver.Value, error) {
	rows, err := s.c.queryViaStmt(s.ctx, sql, namedValues(args))
	if err != nil {
		return nil, err
	}
	read, err := drainRows(rows)
	if err != nil {
		return nil, err
	}
	s.cols = read.cols
	return read.rows, nil
}

// @implements CRUD-4-1
func (s *driverKeyStatements) write(sql string, args []any) (int64, int64, error) {
	return s.c.execViaStmtWithAffected(s.ctx, sql, namedValues(args))
}

// ExecContext forwards to the base driver, and tracks the transaction state a tx-control statement changes
// ([scpMysqlConn.inTx]).
// @implements CRUD-4, PERF-1, RAW-2-2
func (c *scpMysqlConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	e, ok := c.base.(driver.ExecerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	res, err := e.ExecContext(ctx, query, args)
	if err == driver.ErrSkip {
		return c.execViaStmt(ctx, query, args)
	}
	c.track(query, err)
	return res, err
}

// track keeps [scpMysqlConn.inTx] after query ran, or failed with err. MySQL commits before some statements by itself, also
// before one that fails, and a deadlock undoes the whole transaction.
// @implements CRUD-4, TX-10-3
func (c *scpMysqlConn) track(query string, err error) {
	if err != nil && c.inTx && undoneByServer(nil, err) {
		c.inTx = false
		return
	}
	first := strings.TrimSpace(query)
	for _, word := range []string{"INSERT", "UPDATE", "DELETE", "SELECT", "WITH"} {
		if len(first) > len(word) && strings.EqualFold(first[:len(word)], word) {
			return
		}
	}
	sql := commentRe.ReplaceAllString(query, " ")
	switch effect := txControlEffect(sql); {
	case effect > 0 && err == nil:
		c.inTx = true
	case effect < 0, commitsFirstRe.MatchString(sql) && !temporaryRe.MatchString(sql):
		// A COMMIT / ROLLBACK that errored leaves the connection in an unknown state; the runtime
		// destroys such a connection rather than reuse it.
		c.inTx = false
	}
}

// execViaStmt executes a statement with parameters through its prepared statement ([scpMysqlConn.stmt]).
// @implements PERF-1
func (c *scpMysqlConn) execViaStmt(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	stmt, err := c.stmt(ctx, query)
	if err != nil {
		return nil, err
	}
	if se, ok := stmt.(driver.StmtExecContext); ok {
		return se.ExecContext(ctx, args)
	}
	return stmt.Exec(namedToValues(args)) //nolint:staticcheck
}

// execViaStmtWithAffected is [scpMysqlConn.execViaStmt] with the insert id and the number of rows the write wrote, which
// the application's own DELETE … RETURNING answers by ([driverKeyStatements]).
// @implements CRUD-4, PERF-1
func (c *scpMysqlConn) execViaStmtWithAffected(ctx context.Context, query string, args []driver.NamedValue) (int64, int64, error) {
	res, err := c.execViaStmt(ctx, query, args)
	if err != nil {
		return 0, 0, err
	}
	lastID, err := res.LastInsertId()
	if err != nil {
		return 0, 0, err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return 0, 0, err
	}
	return lastID, affected, nil
}

// ── What a write on MySQL yields the primary keys of its rows by ───────────

// mysqlKeys is the TS `_WrittenKeys` (src/scp/leaf-transport.ts) as the write runs it ([mysqlReturning], [keysBefore]),
// made by the producer of the statement (src/scp/makesql/mysql-returning.ts) and read by the leaf ([writtenKeysOf]):
//
//   - before: read, and the rows locked, first. The rows are the answer; when there is none, the write is not run.
//   - after: read after the write. The rows are the answer.
//   - neither: the answer is one row, `{ <idColumn>: <insert id> }`, or one of no column when idColumn is "".
//
// @implements CRUD-4-1
type mysqlKeys struct {
	// idColumn is the column the insert id is the value of, "" when none is.
	idColumn string
	before   *keyRead
	after    *keyRead
	// anchorSQL is run before the write, "" when there is none. With it, after binds the insert id alone.
	anchorSQL string
	// counted: fail unless the write wrote as many rows as were read.
	counted bool
	// skipsDuplicate: a duplicate key (error 1062) is a row that was left out — the answer is empty.
	skipsDuplicate bool
	// duplicates, of a list, read once a duplicate failed the write: the text of a statement over the list, the first param
	// of the write, or NULL. The rows of that one are its records, in order, that have the key of a row (`found`) or of
	// another record, by any unique index; `keys` names the keys a record has in common with others. The write and after have
	// three more params: the first and the last record they are of, and a JSON list of the numbers they leave out.
	duplicates *keyRead
}

// keyRead is a read of primary keys: its statement, complete, and its params.
// @implements CRUD-4-1
type keyRead struct {
	sql  string
	args []any
}

// deleteReturningRe is `DELETE FROM <table> … WHERE … RETURNING <columns>`: the write without its RETURNING, the table,
// the text from the table to the RETURNING, and the columns.
// @implements RAW-2-1
var deleteReturningRe = regexp.MustCompile(`(?is)^\s*(delete\s+from\s+(\S+)(.*?\swhere\s.*))\sreturning\s(.+)$`)

// deleteReturning is the write and its keys for `DELETE FROM t WHERE … RETURNING …` of the application's own SQL
// (mysql-returning.ts deleteReturning): its rows are read, and locked, before the write, with the write's params. The
// other writes need the primary key of the table, which a text does not say: MySQL is sent their RETURNING, and refuses
// it. A statement that does not begin with DELETE (its first six characters after the leading white space, in any case)
// is not read further, and has no keys.
// and has no keys.
// @implements RAW-2-1
func deleteReturning(sql string, args []driver.NamedValue) (string, *mysqlKeys) {
	const word = "delete"
	head := strings.TrimLeft(sql, " \t\r\n\f\v")
	if len(head) < len(word) || !strings.EqualFold(head[:len(word)], word) {
		return sql, nil
	}
	m := deleteReturningRe.FindStringSubmatch(sql)
	if m == nil {
		return sql, nil
	}
	return m[1], &mysqlKeys{before: &keyRead{sql: "SELECT " + m[4] + " FROM " + m[2] + m[3] + " FOR UPDATE", args: anyValues(args)}, counted: true}
}

// mysqlErDupEntry is MySQL's duplicate-key error (ER_DUP_ENTRY; mysql-returning.ts MYSQL_ER_DUP_ENTRY).
// @implements CRUD-5-1
const mysqlErDupEntry = 1062

// drainRows materializes a driver.Rows into memory and closes it — a read beside a write runs on the same
// connection before the next statement (a live cursor would block it).
// @implements CRUD-4
func drainRows(rows driver.Rows) (*memRows, error) {
	defer rows.Close()
	cols := append([]string{}, rows.Columns()...)
	var out [][]driver.Value
	for {
		buf := make([]driver.Value, len(cols))
		if err := rows.Next(buf); err != nil {
			if err == io.EOF {
				break
			}
			return nil, err
		}
		// The driver writes the next row over the bytes of this one.
		for i, v := range buf {
			if b, ok := v.([]byte); ok {
				buf[i] = bytes.Clone(b)
			}
		}
		out = append(out, buf)
	}
	return &memRows{cols: cols, rows: out}, nil
}

// memRows is an in-memory driver.Rows (a drained read).
// @implements CRUD-4
type memRows struct {
	cols []string
	rows [][]driver.Value
	i    int
}

// @implements CRUD-4
func (m *memRows) Columns() []string { return m.cols }

// @implements CRUD-4
func (m *memRows) Close() error { return nil }

// @implements CRUD-4
func (m *memRows) Next(dest []driver.Value) error {
	if m.i >= len(m.rows) {
		return io.EOF
	}
	copy(dest, m.rows[m.i])
	m.i++
	return nil
}

// queryViaStmt queries a statement with parameters through its prepared statement ([scpMysqlConn.stmt]).
// @implements PERF-1
func (c *scpMysqlConn) queryViaStmt(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	stmt, err := c.stmt(ctx, query)
	if err != nil {
		return nil, err
	}
	if sq, ok := stmt.(driver.StmtQueryContext); ok {
		return sq.QueryContext(ctx, args)
	}
	return stmt.Query(namedToValues(args)) //nolint:staticcheck
}

// stmt is the statement prepared for query on this connection, prepared on its first use.
// @implements PERF-1
func (c *scpMysqlConn) stmt(ctx context.Context, query string) (driver.Stmt, error) {
	st, err := c.kept.of(query, func() (driver.Stmt, error) { return c.prepareStmt(ctx, query) })
	if err != nil {
		return nil, err
	}
	st.busy = false // a connection of MySQL has one open result at a time
	return st.Stmt, nil
}

// @implements PERF-1
func (c *scpMysqlConn) prepareStmt(ctx context.Context, query string) (driver.Stmt, error) {
	if pc, ok := c.base.(driver.ConnPrepareContext); ok {
		return pc.PrepareContext(ctx, query)
	}
	return c.base.Prepare(query)
}

// @implements PERF-1
func namedToValues(args []driver.NamedValue) []driver.Value {
	out := make([]driver.Value, len(args))
	for i, a := range args {
		out[i] = a.Value
	}
	return out
}

// anyValues is the values of a driver call's params, as [keyStatements] binds them.
// @implements CRUD-4-1
func anyValues(args []driver.NamedValue) []any {
	out := make([]any, len(args))
	for i, a := range args {
		out[i] = a.Value
	}
	return out
}

// namedValues is params as a driver call binds them.
// @implements CRUD-4-1
func namedValues(args []any) []driver.NamedValue {
	out := make([]driver.NamedValue, len(args))
	for i, a := range args {
		out[i] = driver.NamedValue{Ordinal: i + 1, Value: a}
	}
	return out
}

// Ensure the base's resource cleanup is reachable (defensive; go-sql-driver implements io.Closer).
// @implements CRUD-4
var _ io.Closer = (*scpMysqlConn)(nil)
