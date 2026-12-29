// litedbmodel v2 SCP — SQL driver seam (database/sql).
//
// The runtime executes rendered SQL through the standard database/sql surface, so the SAME
// runtime plugs into any driver (the conformance bar uses an in-proc pure-Go SQLite —
// modernc.org/sqlite — the sanctioned in-proc substitute for a docker integration DB; a
// pgx/mysql driver plugs into the same seam later, language-axis + the deferred live
// PG/MySQL cross-language pass).
//
// Value marshalling at the boundary mirrors the TS reference:
//   - a wire param is converted ONCE to a driver-bindable arg (driverValue); a record or a list is
//     JSON-serialized to a text param, preserving key order.
//   - a result row column is read back as a bc Value (int64 for integers, float64, string, []byte
//     → string, bool, nil) so the assembled result encodes identically to better-sqlite3's rows.

package litedbmodel_runtime

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	gomysql "github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"modernc.org/sqlite"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// appendJSONString appends a JSON string literal NATIVELY (JS JSON.stringify form) — no encoding/json.
// The exec path (IN-list JSON params, batch rows) must carry no JSON library, so string/key escaping is
// hand-written: `"`/`\` and the C0 control chars escape; unicode is left raw (matching JSON.stringify's
// default, byte-true to the TS reference + the codegen cell's jsonEscapeInto).
// @implements SQL-2
func appendJSONString(b []byte, s string) []byte {
	const hex = "0123456789abcdef"
	b = append(b, '"')
	for _, r := range s {
		switch r {
		case '"', '\\':
			b = append(b, '\\', byte(r))
		case '\n':
			b = append(b, `\n`...)
		case '\r':
			b = append(b, `\r`...)
		case '\t':
			b = append(b, `\t`...)
		case '\b':
			b = append(b, `\b`...)
		case '\f':
			b = append(b, `\f`...)
		default:
			if r < 0x20 {
				b = append(b, '\\', 'u', '0', '0', hex[r>>4], hex[r&0xf])
			} else {
				b = utf8.AppendRune(b, r)
			}
		}
	}
	return append(b, '"')
}

// SQLDB is the minimal database/sql surface the runtime needs (a *sql.DB or *sql.Tx satisfies it).
// @implements RW-1
type SQLDB interface {
	Query(query string, args ...any) (*sql.Rows, error)
	Exec(query string, args ...any) (sql.Result, error)
}

// txDatabase is the transaction-capable database/sql surface (a *sql.DB satisfies all). Conn checks out ONE
// OWNED pooled connection (Phase D / #94 — the tx restructure: the runtime issues its OWN
// BEGIN/COMMIT/ROLLBACK/SET tx-control as REAL SQL strings THROUGH the seam on this one owned
// connection, so a registered middleware OBSERVES them). The tx machinery ([ExecutionContext]'s
// connectionFor) asserts this surface off the base db to check out the tx-owned *sql.Conn.
// @implements GEN-3
type txDatabase interface {
	Conn(ctx context.Context) (*sql.Conn, error)
	Begin() (*sql.Tx, error)
	BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error)
}

// connSQLDB adapts an OWNED *sql.Conn to the [SQLDB] surface (Phase D / #94 tx restructure): every
// statement — including the runtime's OWN BEGIN/COMMIT/ROLLBACK/SET tx-control — runs on the SAME one
// owned pooled connection via the connection-bound ExecContext/QueryContext. This is what lets the
// runtime issue tx-control as REAL SQL strings THROUGH the seam (middleware-visible), on the pinned
// connection, without a *sql.Tx handle (whose BEGIN/Commit/Rollback are opaque method calls the seam
// can't observe). A *sql.Conn is exactly ONE pooled connection held for its lifetime — the same
// ownership guarantee a *sql.Tx gives — so concurrent transactions each own a DISTINCT connection.
// @implements REQ-2, PERF-1
type connSQLDB struct {
	conn *sql.Conn
	ctx  context.Context //nolint:containedctx // the owned-conn seam rides the tx's Go ctx (§3)
	// cache is the tx's per-connection prepared-statement cache (present ⇒ the tx-owned path reuses a
	// *sql.Stmt bound to THIS *sql.Conn across the tx body; nil ⇒ prepare-per-call, byte-identical).
	// Every cached stmt is closed at tx teardown (the handles are bound to conn and must not outlive it).
	cache *txStmtCache
	// notPG: conn is known not to be of PostgreSQL, from where the runtime took it ([mayBeBytea]).
	notPG bool
}

// @implements PERF-1
func (c connSQLDB) Query(query string, args ...any) (*sql.Rows, error) {
	return onPlan(c, query, args, c.conn.QueryContext)
}

// @implements PERF-1
func (c connSQLDB) Exec(query string, args ...any) (sql.Result, error) {
	return onPlan(c, query, args, c.conn.ExecContext)
}

// onPlan runs query by run. pgx keeps the statements a PostgreSQL connection prepared, and the server refuses one when, since a
// change to the table, its result or its parameters have other types (0A000, or a failure of the statement itself, class 42):
// pgx then forgets it, and a read runs once more. A write may have saved a part of what it did (a CALL). In a transaction the refusal aborts all of it, so there a
// statement of the columns the table has (`*`) is prepared anew.
// @implements PERF-1-1, SQL-4
func onPlan[R any](c connSQLDB, query string, args []any, run func(context.Context, string, ...any) (R, error)) (R, error) {
	if hasStar(query) && pgTxStatus(c.conn) == 'T' {
		return run(c.ctx, query, slices.Insert(slices.Clone(args), 0, any(pgx.QueryExecModeDescribeExec))...)
	}
	result, err := run(c.ctx, query, args...)
	if err != nil {
		var refused *pgconn.PgError
		if errors.As(err, &refused) && (refused.Code == "0A000" || strings.HasPrefix(refused.Code, "42")) && isReadOnlyStatement(query) && pgTxStatus(c.conn) == 'I' {
			if again, err := run(c.ctx, query, args...); err == nil {
				return again, nil
			}
		}
	}
	return result, err
}

// hasStar reports a `*` other than that of `count(*)`: the columns are those the table has when the statement runs.
// @implements PERF-1-1
func hasStar(query string) bool {
	for i := range len(query) {
		if query[i] == '*' && (i == 0 || query[i-1] != '(') {
			return true
		}
	}
	return false
}

// callerTxSQLDB is a transaction the caller began ([ContextForDBCtx]) as a [SQLDB]: each of its statements runs
// under the Go context of the ctx it is issued on.
// @implements REQ-1
type callerTxSQLDB struct {
	tx  *sql.Tx
	ctx context.Context //nolint:containedctx // the statements ride the ctx's Go context
}

// @implements REQ-1
func (c callerTxSQLDB) Query(query string, args ...any) (*sql.Rows, error) {
	return c.tx.QueryContext(c.ctx, query, args...)
}

// @implements REQ-1
func (c callerTxSQLDB) Exec(query string, args ...any) (sql.Result, error) {
	return c.tx.ExecContext(c.ctx, query, args...)
}

// queryCached reuses a tx-cached *sql.Stmt via PREPARE-ON-REPEAT (see [txStmtCache]): a statement runs
// DIRECTLY on first sight and is prepared+reused only when it REPEATS within the tx. A prepare failure
// (e.g. a driver that refuses to PREPARE a tx-control verb) FALLS BACK to a direct QueryContext — it
// never fails a statement the direct path would have run (byte-identical).
// @implements PERF-1, SQL-4
func (c connSQLDB) queryCached(query string, args []any) (*sql.Rows, error) {
	var rows *sql.Rows
	var err error
	if st := c.cache.stmtFor(c.ctx, query); st != nil {
		rows, err = st.QueryContext(c.ctx, args...)
	} else {
		rows, err = c.Query(query, args...)
	}
	if err != nil {
		return nil, mapSqliteError(err)
	}
	return rows, nil
}

// execCached reuses a tx-cached *sql.Stmt via PREPARE-ON-REPEAT for a write; on first sight (or a
// prepare failure) it runs directly via ExecContext (byte-identical). Tx-control (BEGIN/COMMIT/
// ROLLBACK/SET) is excluded by cacheableStmt and always runs directly.
// @implements PERF-1, SQL-4
func (c connSQLDB) execCached(query string, args []any) (sql.Result, error) {
	var res sql.Result
	var err error
	if st := c.cache.stmtFor(c.ctx, query); st != nil {
		res, err = st.ExecContext(c.ctx, args...)
	} else {
		res, err = c.Exec(query, args...)
	}
	if err != nil {
		return nil, mapSqliteError(err)
	}
	return res, nil
}

// driverValue converts one wire value to the arg the driver binds, once. A scalar binds as its Go value;
// a record or a list binds as its JSON text, matching TS's `JSON.stringify` (plain numbers, key insertion
// order preserved).
//
// A whole number binds as int64 whichever numeric kind carries it. go-sql-driver's binary
// prepared-statement protocol sends a float64 as DOUBLE, which MySQL rejects for an integer slot such as
// `LIMIT ?` (Error 1210); both drivers coerce int↔numeric otherwise. An integer binds exactly: widening it
// to float64 rounds an id above 2^53 to its neighbour, so `WHERE id = ?` binds a different row (#346).
// @implements GEN-12, COL-8
func driverValue(w wire.WireValue) any {
	if s, ok := w.ReadString(); ok {
		return s
	}
	if n, ok := w.ReadInt(); ok {
		return n
	}
	if f, ok := w.ReadFloat(); ok {
		return f
	}
	if b, ok := w.ReadBool(); ok {
		return b
	}
	if w.IsNull() {
		return nil
	}
	return string(appendJSON(nil, w))
}

// pgArgs is args as a PostgreSQL statement binds them, after the middleware (which has the numbers). pgx narrows a
// float64 bound to a REAL with no check, to an infinity or to zero: a number a float32 does not hold goes as its text,
// which the database reads as the type of its column. args is copied only when one of them changes.
// @implements SQL-2
func pgArgs(args []any) []any {
	out, _ := narrowNumbers(args)
	return out
}

// @implements SQL-2
func narrowNumbers(args []any) ([]any, bool) {
	var out []any
	for i, arg := range args {
		var bound any
		switch v := arg.(type) {
		case float64:
			// Comparisons alone: false for NaN and for an infinity.
			if a := math.Abs(v); !(a > math.MaxFloat32 && a <= math.MaxFloat64 || a < math.SmallestNonzeroFloat32 && a > 0) {
				continue
			}
			bound = strconv.FormatFloat(v, 'g', -1, 64)
		case []any:
			list, changed := narrowNumbers(v)
			if !changed {
				continue
			}
			bound = list
		default:
			continue
		}
		if out == nil {
			out = slices.Clone(args)
		}
		out[i] = bound
	}
	if out == nil {
		return args, false
	}
	return out, true
}

// appendJSON appends a wire value the way TS's `JSON.stringify` prints it: numbers as plain JSON numbers
// (no `$bigint`/`{float}` tag — this is the DB-payload boundary, not the conformance corpus), a whole
// float as an integer, object keys in their order.
// @implements SQL-2
func appendJSON(b []byte, w wire.WireValue) []byte {
	if w.IsList() {
		b = append(b, '[')
		for i, e := range w.Items {
			if i > 0 {
				b = append(b, ',')
			}
			b = appendJSON(b, e)
		}
		return append(b, ']')
	}
	if w.IsRow() {
		b = append(b, '{')
		for i, f := range w.Entries {
			if i > 0 {
				b = append(b, ',')
			}
			b = append(appendJSONString(b, f.Key), ':')
			b = appendJSON(b, f.Val)
		}
		return append(b, '}')
	}
	switch v := driverValue(w).(type) {
	case string:
		return appendJSONString(b, v)
	case int64:
		return strconv.AppendInt(b, v, 10)
	case float64:
		return strconv.AppendFloat(b, v, 'g', -1, 64)
	case bool:
		return strconv.AppendBool(b, v)
	}
	return append(b, "null"...)
}

// scanCell converts one scanned column (database/sql's dynamic type) to its wire cell, matching the
// TS row encoding: an INTEGER column stays an exact int64 (the wire carries int and float as DISTINCT
// kinds, so a column declared `Int` cannot be satisfied by a float), real → float, bool → bool,
// text/[]byte → string, NULL → null. (The bc-int / `$bigint` encoding is reserved for render-path
// arithmetic values, not rows.)
// @implements GEN-12, COL-8
func scanCell(v any) wire.WireValue {
	switch t := v.(type) {
	case nil:
		return wire.WireNull()
	case int64:
		return wire.WireInt(t)
	case float64:
		return wire.WireFloat(t)
	case float32: // a MySQL FLOAT read by the text protocol
		return wire.WireFloat(shortestFloat32(float64(t)))
	case bool:
		return wire.WireBool(t)
	case []byte:
		return wire.WireStr(string(t))
	case string:
		return wire.WireStr(t)
	default:
		return wire.WireStr(fmt.Sprintf("%v", t))
	}
}

// needsType reports whether a cell's value may depend on its column's type ([typedCell]). The pgx and SQLite drivers
// scan a TIMESTAMP / DATE column as a native time.Time (MySQL returns these as text), pgx an array as its text.
// @implements GEN-12, COL-8
func needsType(v any) bool {
	switch t := v.(type) {
	case time.Time, float64, numberBytes, numberText:
		return true
	case string:
		return strings.HasPrefix(t, "{")
	}
	return false
}

// isBytes reports a cell of bytes, which on PostgreSQL is a bytea or a JSON document ([typedCell]).
// @implements GEN-12-2
func isBytes(v any) bool {
	_, ok := v.([]byte)
	return ok
}

// typedCell is [scanCell] for a cell whose value depends on its column's type name too: a time, a PostgreSQL
// REAL (the driver widens the float32), a PostgreSQL array (its text), a PostgreSQL bytea (its base64 text) and a MySQL
// BIT. Every other cell is scanCell's.
// @implements GEN-12, COL-8
func typedCell(v any, column columnType) (wire.WireValue, error) {
	switch t := v.(type) {
	case []byte:
		if column.name == "BYTEA" {
			return wire.WireStr(base64.StdEncoding.EncodeToString(t)), nil
		}
	case numberBytes:
		if column.name == "BIT" {
			n, err := bitValue(t)
			return wire.WireInt(n), err
		}
		return wire.WireStr(string(t)), nil
	case numberText:
		if !isBits(column.name) {
			return typedCell(t.text, column)
		}
		if column.name != "BIT" {
			return wire.WireValue{}, errors.New("a VARBIT is no number")
		}
		n, err := bitsValue(t.text)
		if t.flag && n&^1 == 0 {
			return wire.WireBool(n == 1), err
		}
		return wire.WireInt(n), err
	case time.Time:
		return wire.WireStr(timeText(t, column)), nil
	case float64:
		if column.name == "FLOAT4" {
			return wire.WireFloat(shortestFloat32(t)), nil
		}
	case string:
		if element, ok := strings.CutPrefix(column.name, "_"); ok {
			return pgArray(t, element)
		}
	}
	return scanCell(v), nil
}

// bitValue is the integer a BIT cell holds: MySQL gives its bytes, the highest first.
// @implements COL-8
func bitValue(raw []byte) (int64, error) {
	var n uint64
	for _, b := range raw {
		n = n<<8 | uint64(b)
	}
	if n > math.MaxInt64 {
		return 0, errors.New("a BIT value is outside the int range (an i64)")
	}
	return int64(n), nil
}

// isBits is whether a type of PostgreSQL is of bits.
// @implements COL-8
func isBits(name string) bool { return name == "BIT" || name == "VARBIT" }

// bitsValue is the integer a BIT cell of PostgreSQL holds, of its digits.
// @implements COL-8
func bitsValue(digits string) (int64, error) {
	n, err := strconv.ParseInt(digits, 2, 64)
	if err != nil {
		return 0, errors.New("a BIT value is outside the int range (an i64)")
	}
	return n, nil
}

// shortestFloat32 is the float64 of the shortest decimal that is the float32 `f` — the number PostgreSQL prints.
// @implements GEN-12, COL-8
func shortestFloat32(f float64) float64 {
	short, _ := strconv.ParseFloat(strconv.FormatFloat(f, 'g', -1, 32), 64)
	return short
}

// timeText is the text of a time cell, the SAME one the rust driver emits and PostgreSQL prints: the UTC wall
// clock `YYYY-MM-DD HH:MM:SS`, with its sub-second digits (at most 6, no trailing zero) when it has any, and the
// offset `+00` of a TIMESTAMPTZ; MySQL prints every digit the column declares — NOT Go's default `%v` (`… +0000 UTC`). A DATE column's cell is its date; SQLite
// types no value, so one that holds a time of day keeps it.
// @implements GEN-12, COL-8
func timeText(t time.Time, column columnType) string {
	t = t.UTC()
	switch {
	case column.name == "DATE" && t.Equal(t.Truncate(24*time.Hour)):
		return t.Format("2006-01-02")
	case column.digits > 0:
		return t.Format("2006-01-02 15:04:05." + strings.Repeat("0", column.digits))
	case column.name == "TIMESTAMPTZ":
		return t.Format("2006-01-02 15:04:05.999999") + "+00"
	}
	return t.Format("2006-01-02 15:04:05.999999")
}

// pgArray reads a PostgreSQL array's text (`{1,NULL,"a b"}`) as a list; an array of arrays nests.
// @implements GEN-12, COL-8, SEC-4
func pgArray(text, element string) (wire.WireValue, error) {
	at := 0
	var list func() (wire.WireValue, error)
	malformed := func() (wire.WireValue, error) {
		return wire.WireValue{}, errors.New("scp pg driver: expected " + element + " array, got a string of another form")
	}
	list = func() (wire.WireValue, error) {
		at++ // {
		items := []wire.WireValue{}
		for at < len(text) {
			switch text[at] {
			case '}':
				at++
				return wire.WireListOf(items), nil
			case ',':
				at++
			case '{':
				inner, err := list()
				if err != nil {
					return inner, err
				}
				items = append(items, inner)
			case '"':
				var cell []byte
				for at++; at < len(text) && text[at] != '"'; at++ {
					if text[at] == '\\' {
						at++
					}
					if at < len(text) {
						cell = append(cell, text[at])
					}
				}
				at++                    // "
				if element == "BYTEA" { // its hex, `\x…`; as a bytea, its base64 text
					b, err := hex.DecodeString(strings.TrimPrefix(string(cell), `\x`))
					if err != nil {
						return malformed()
					}
					cell = []byte(base64.StdEncoding.EncodeToString(b))
				}
				items = append(items, wire.WireStr(string(cell)))
			default:
				end := at + strings.IndexAny(text[at:], ",}")
				if end < at {
					return malformed()
				}
				item, err := pgElement(text[at:end], element)
				if err != nil {
					return item, err
				}
				items = append(items, item)
				at = end
			}
		}
		return malformed()
	}
	return list()
}

// pgElement is the value of an unquoted array element.
// @implements GEN-12, COL-8
func pgElement(text, element string) (wire.WireValue, error) {
	if text == "NULL" {
		return wire.WireNull(), nil
	}
	switch element {
	case "INT2", "INT4", "INT8":
		n, err := strconv.ParseInt(text, 10, 64)
		return wire.WireInt(n), err
	case "FLOAT4", "FLOAT8":
		f, err := strconv.ParseFloat(text, 64)
		return wire.WireFloat(f), err
	case "BOOL":
		return wire.WireBool(text == "t"), nil
	}
	return wire.WireStr(text), nil
}

// columnType is the driver's name of a column's type, and the sub-second digits a MySQL DATETIME / TIMESTAMP declares.
// @implements GEN-12, COL-8
type columnType struct {
	name   string
	digits int
}

// columnTypes is the type of each column of the result.
// @implements GEN-12, COL-8
func columnTypes(rows *sql.Rows) ([]columnType, error) {
	types, err := rows.ColumnTypes()
	if err != nil {
		return nil, mapSqliteError(err)
	}
	out := make([]columnType, len(types))
	for i, ct := range types {
		out[i].name = ct.DatabaseTypeName()
		if out[i].name == "DATETIME" || out[i].name == "TIMESTAMP" {
			if _, digits, ok := ct.DecimalSize(); ok && digits <= 6 {
				out[i].digits = int(digits)
			}
		}
	}
	return out, nil
}

// readSpec is how a connection reads the rows of one statement besides the statement itself ([statementIntent.Read]),
// carried by its last argument: on MySQL, which has no RETURNING, the plan that gives the primary keys of the rows a
// write writes (returning, [mysqlKeys]), and the passthrough columns, whose bytes are read as their base64 text
// (binary). A statement may carry both. mysql: the statement runs on MySQL, whose driver gives every text and time as
// bytes too ([readSpec.scanColumns]). numbers: the declared fields of the rows of a statement on MySQL or PostgreSQL,
// whose numbers and booleans may be BIT columns ([numberCell]). each reads the rows itself, of a statement that has none of these
// ([queryEach]): the connection then yields none.
// @implements GEN-12, CRUD-4-1
type readSpec struct {
	each      func(*sql.Rows) error
	returning *mysqlKeys
	binary    []wire.WireValue
	mysql     bool
	numbers   []Field
}

// passthroughSpec is the spec of a statement whose cast names passthrough columns, nil when it names none. The statement
// runs on the database db names, of the dialect bound says.
// @implements GEN-12, CRUD-4-1
func passthroughSpec(cast wire.WireValue, bound leafBinding, db string) *readSpec {
	if columns := cast.Get("passthrough").Items; len(columns) > 0 {
		return &readSpec{binary: columns, mysql: bound.dialectOf(db) == "mysql"}
	}
	return nil
}

// returningSpec is the spec of a write whose rows give their primary keys by `keys` (built by [writtenKeysOf]), with
// the passthrough columns of `read` (nil ⇒ none). The spec and its plan are one allocation.
// @implements GEN-12, CRUD-4-1
func returningSpec(keys mysqlKeys, read *readSpec) *readSpec {
	spec := &struct {
		readSpec
		plan mysqlKeys
	}{plan: keys}
	spec.returning = &spec.plan
	if read != nil {
		spec.binary, spec.mysql, spec.numbers = read.binary, read.mysql, read.numbers
	}
	return &spec.readSpec
}

// scan is how the rows of the statement are read: [scanRows], or, with columns that have a scan target of their own,
// [readSpec.scanColumns].
// @implements GEN-12, CRUD-4-1
func (s *readSpec) scan() func(*sql.Rows, bool) ([]wire.WireValue, error) {
	if s == nil || len(s.binary) == 0 && s.numbers == nil {
		return scanRows
	}
	return s.scanColumns
}

// queryRows runs a SELECT/RETURNING statement and returns the rows as wire rows (column order
// preserved), or a mapped SqlFailure. A [cachedSQLDB] reuses the statement it prepared. The last argument may be the
// [readSpec] of the statement: a write that gives the primary keys of its rows returns them ([mysqlReturning]), and
// passthrough columns are read as text ([readSpec.scanColumns]).
// @implements GEN-12, PERF-1
func queryRows(db SQLDB, query string, args []any) ([]wire.WireValue, error) {
	if n := len(args); n > 0 {
		if spec, ok := args[n-1].(*readSpec); ok {
			if spec.returning != nil {
				return mysqlReturning(db, query, args[:n-1], spec)
			}
			if spec.each != nil {
				return queryWith(db, query, args[:n-1], func(rows *sql.Rows, _ bool) ([]wire.WireValue, error) {
					defer rows.Close()
					return nil, spec.each(rows)
				})
			}
			return queryWith(db, query, args[:n-1], spec.scan())
		}
	}
	return queryWith(db, query, args, scanRows)
}

// queryWith is [queryRows] of a statement, its rows read by scan.
// @implements GEN-12, CRUD-4-1
func queryWith(db SQLDB, query string, args []any, scan func(*sql.Rows, bool) ([]wire.WireValue, error)) ([]wire.WireValue, error) {
	args = textArrays(args)
	bytea := mayBeBytea(db)
	if c, ok := db.(cachedSQLDB); ok {
		rows, err := c.queryCached(query, args)
		if err != nil {
			return nil, err // already mapped by queryCached
		}
		return scan(rows, bytea)
	}
	rows, err := db.Query(query, args...)
	if err != nil {
		return nil, mapSqliteError(err)
	}
	return scan(rows, bytea)
}

// mayBeBytea reports whether bytes of a cell read from db may be a PostgreSQL bytea: not where db is known not to be of
// PostgreSQL (MySQL, which gives its texts as bytes too, and SQLite).
// @implements GEN-12-2
func mayBeBytea(db SQLDB) bool {
	switch d := db.(type) {
	case *sql.DB:
		return !notPostgres(d)
	case connSQLDB:
		return !d.notPG
	}
	return true
}

// notPostgres reports whether db is of a MySQL or a SQLite driver.
// @implements GEN-12-2
func notPostgres(db txDatabase) bool {
	sqlDB, ok := db.(*sql.DB)
	if !ok {
		return false
	}
	switch sqlDB.Driver().(type) {
	case scpMysqlDriver, *gomysql.MySQLDriver, *sqlite.Driver:
		return true
	}
	return false
}

// scanRows drains a *sql.Rows into wire rows (the shared scan the cached + uncached paths use). It
// closes rows before returning (both paths hand it ownership).
// @implements GEN-12
func scanRows(rows *sql.Rows, bytea bool) ([]wire.WireValue, error) {
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, mapSqliteError(err)
	}
	raw, ptrs := scanTargets(len(cols))
	return scanInto(rows, cols, raw, ptrs, bytea)
}

// scanColumns is [scanRows] of a statement with columns that have a scan target of their own: a number or a boolean on
// MySQL ([numberCell]), and a passthrough column, a cell of which that is bytes — on PostgreSQL a BYTEA, on SQLite a
// BLOB value (row by row) — is read as their base64 text, and then each passthrough cell is text ([passthroughText]).
// On MySQL, whose driver gives every text and time as bytes too, only a column it scans as bytes (a binary type,
// [bytesType]) is.
// @implements GEN-12, CRUD-4-1
func (s *readSpec) scanColumns(rows *sql.Rows, bytea bool) ([]wire.WireValue, error) {
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, mapSqliteError(err)
	}
	var types []*sql.ColumnType
	if s.mysql && len(s.binary) > 0 {
		if types, err = rows.ColumnTypes(); err != nil {
			return nil, mapSqliteError(err)
		}
	}
	raw, ptrs := scanTargets(len(cols))
	for _, f := range s.numbers {
		if len(f.Children) == 1 && (f.Children[0].Kind == "int" || f.Children[0].Kind == "bool") && !s.mysql {
			if err := noBitList(rows, cols, f.Name); err != nil {
				return nil, err
			}
		}
		if f.Kind != "int" && f.Kind != "bool" {
			continue
		}
		for i, c := range cols {
			if c == f.Name {
				ptrs[i] = numberCell{&raw[i], f.Kind == "bool"}
			}
		}
	}
	for _, column := range s.binary {
		for i, c := range cols {
			if c == column.AsString() {
				ptrs[i] = binaryCell{cell: &raw[i], text: s.mysql && types[i].ScanType() != bytesType}
			}
		}
	}
	out, err := scanInto(rows, cols, raw, ptrs, bytea && !s.mysql)
	if err != nil {
		return nil, err
	}
	for _, column := range s.binary {
		castColumn(out, column.AsString(), passthroughText)
	}
	return out, nil
}

// noBitList fails where the column name, declared a list of numbers, is a PostgreSQL array of bits, which are none.
// @implements COL-8
func noBitList(rows *sql.Rows, cols []string, name string) error {
	types, err := columnTypes(rows)
	if err != nil {
		return err
	}
	for i, c := range cols {
		if c == name && isBits(strings.TrimPrefix(types[i].name, "_")) {
			return fmt.Errorf("column %s: an array of bits is no list of numbers", name)
		}
	}
	return nil
}

// bytesType is the scan type go-sql-driver/mysql gives a column of a binary type.
// @implements GEN-12, CRUD-4-1
var bytesType = reflect.TypeOf([]byte(nil))

// numberCell is the scan target of a column declared a number or a boolean: its bytes on MySQL and its text on PostgreSQL,
// which are those of a BIT column or of a value of another type, are told apart by the column's type ([typedCell]).
// @implements COL-8
type numberCell struct {
	cell *any
	flag bool // a boolean
}

// @implements COL-8
func (c numberCell) Scan(src any) error {
	switch v := src.(type) {
	case []byte:
		*c.cell = numberBytes(bytes.Clone(v))
	case string:
		*c.cell = numberText{v, c.flag}
	default:
		*c.cell = src
	}
	return nil
}

// numberBytes is the bytes a column declared a number or a boolean has.
type numberBytes []byte

// numberText is the text a column declared a number or a boolean has.
type numberText struct {
	text string
	flag bool
}

// binaryCell is the scan target of a passthrough cell ([readSpec.scanColumns]): bytes as their base64 text (as a
// string, when the driver gives the column's text as bytes — MySQL, [readSpec.scanColumns]), any other value as the driver
// gives it.
// @implements GEN-12, CRUD-4-1
type binaryCell struct {
	cell *any
	text bool
}

// @implements GEN-12, CRUD-4-1
func (c binaryCell) Scan(src any) error {
	switch b, isBytes := src.([]byte); {
	case isBytes && c.text:
		*c.cell = string(b)
	case isBytes:
		*c.cell = base64.StdEncoding.EncodeToString(b)
	default:
		*c.cell = src
	}
	return nil
}

// scanTargets is one reusable scan-target pair for a whole result set (raw cells + their pointers): rows.Scan
// overwrites raw[i] each row, and scanCell copies the cell out into the wire row immediately, so the same backing
// arrays serve every row.
// @implements GEN-12, CRUD-4-1
func scanTargets(n int) (raw, ptrs []any) {
	raw = make([]any, n)
	ptrs = make([]any, n)
	for i := range raw {
		ptrs[i] = &raw[i]
	}
	return raw, ptrs
}

// scanInto reads every row of rows into wire rows through the scan targets ([scanTargets]).
// @implements GEN-12, CRUD-4-1, SEC-4
func scanInto(rows *sql.Rows, cols []string, raw, ptrs []any, bytea bool) ([]wire.WireValue, error) {
	var err error
	var types []columnType // the columns' types, looked up at the first cell that needs its own
	// The fields of the rows, in blocks that hold twice as many rows as the one before: a row costs no
	// allocation of its own, and a row already read is never moved.
	var blocks [][]wire.WireField
	n, room, w := 0, 0, len(cols)
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return nil, mapSqliteError(err)
		}
		if room == 0 {
			room = 1 << min(len(blocks), maxBlockDoublings)
			blocks = append(blocks, make([]wire.WireField, 0, room*w))
		}
		room--
		n++
		last := &blocks[len(blocks)-1]
		*last = (*last)[:len(*last)+w]
		fields := (*last)[len(*last)-w:]
		for i, c := range cols {
			if !needsType(raw[i]) && !(bytea && isBytes(raw[i])) {
				fields[i] = wire.WireField{Key: c, Val: scanCell(raw[i])}
				continue
			}
			if types == nil {
				if types, err = columnTypes(rows); err != nil {
					return nil, err
				}
			}
			cell, err := typedCell(raw[i], types[i])
			if err != nil {
				return nil, fmt.Errorf("column %s: %w", c, err)
			}
			fields[i] = wire.WireField{Key: c, Val: cell}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, mapSqliteError(err)
	}
	out := make([]wire.WireValue, 0, n)
	for _, block := range blocks {
		// Each row is capped at its own end, so growing one cannot reach the next. (A result without columns
		// has no blocks to cut: its rows are empty.)
		for at := 0; w > 0 && at < len(block); at += w {
			out = append(out, wire.WireRowOf(block[at:at+w:at+w]))
		}
	}
	for len(out) < n {
		out = append(out, wire.WireRowOf(nil))
	}
	return out, nil
}

// textArrays is `args` with every list of texts as the text of a PostgreSQL array, which a column of any type takes. A
// list keeps its values up to here: pgx has no way to write one for a type that it does not know, as an ENUM's.
// @implements SQL-2
func textArrays(args []any) []any {
	copied := false
	for i, arg := range args {
		list, ok := arg.([]any)
		if !ok || !areTexts(list) {
			continue
		}
		if !copied {
			args, copied = append([]any(nil), args...), true
		}
		args[i] = arrayText(list)
	}
	return args
}

// @implements SQL-2
func areTexts(list []any) bool {
	for _, v := range list {
		if _, ok := v.(string); !ok && v != nil {
			return false
		}
	}
	return true
}

// arrayText writes `list`, of strings and nil, as PostgreSQL writes an array: `{"a","b\"c",NULL}`.
// @implements SQL-2
func arrayText(list []any) string {
	size := 2
	for _, v := range list {
		s, _ := v.(string)
		size += len(s) + len(`"",`)
	}
	out := make([]byte, 0, size+len("NULL"))
	out = append(out, '{')
	for i, v := range list {
		if i > 0 {
			out = append(out, ',')
		}
		s, ok := v.(string)
		if !ok {
			out = append(out, "NULL"...)
			continue
		}
		out = append(out, '"')
		for {
			at := strings.IndexAny(s, `"\\`)
			if at < 0 {
				break
			}
			out = append(append(out, s[:at]...), '\\', s[at])
			s = s[at+1:]
		}
		out = append(append(out, s...), '"')
	}
	return string(append(out, '}'))
}

// maxBlockDoublings is how often [scanInto] doubles the rows it makes room for at a time: up to 256.
// @implements GEN-17
const maxBlockDoublings = 8

// execWrite runs a non-returning write and returns (rowsAffected, lastInsertRowid), or a mapped
// SqlFailure. Mirrors better-sqlite3's `run` → {changes, lastInsertRowid}. A [cachedSQLDB] reuses the statement it
// prepared.
// @implements CRUD-4, PERF-1
func execWrite(db SQLDB, query string, args []any) (changes int64, lastInsert int64, err error) {
	args = textArrays(args)
	if c, ok := db.(cachedSQLDB); ok {
		res, e := c.execCached(query, args)
		if e != nil {
			return 0, 0, e
		}
		return writeCounts(res)
	}
	res, e := db.Exec(query, args...)
	if e != nil {
		return 0, 0, mapSqliteError(e)
	}
	return writeCounts(res)
}

// writeCounts reads the counts of a write. LastInsertId fails on a driver without one (PostgreSQL), which is not a
// failure of the write: its value is then 0.
// @implements CRUD-4
func writeCounts(res sql.Result) (changes int64, lastInsert int64, err error) {
	if changes, err = res.RowsAffected(); err != nil {
		return 0, 0, mapSqliteError(err)
	}
	lastInsert, _ = res.LastInsertId()
	return changes, lastInsert, nil
}

// cachedSQLDB is a [SQLDB] that ALSO offers prepared-statement-cached execution: queryCached /
// execCached reuse a cached *sql.Stmt for the SQL instead of re-preparing per call. The connection
// that owns a stmt cache (a scope's *sql.Conn, [connSQLDB]) implements it;
// queryRows / execWrite prefer it and map driver errors themselves. Returned errors are ALREADY
// mapped (mapSqliteError) so the seam surfaces the SAME failure shape as the uncached path.
// @implements PERF-1
type cachedSQLDB interface {
	SQLDB
	queryCached(query string, args []any) (*sql.Rows, error)
	execCached(query string, args []any) (sql.Result, error)
}
