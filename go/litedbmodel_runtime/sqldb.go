// litedbmodel v2 SCP — SQL driver seam (database/sql).
//
// The runtime executes rendered SQL through the standard database/sql surface, so the SAME
// runtime plugs into any driver (the conformance bar uses an in-proc pure-Go SQLite —
// modernc.org/sqlite — the sanctioned in-proc substitute for a docker integration DB; a
// pgx/mysql driver plugs into the same seam later, spec §10 language-axis + the deferred live
// PG/MySQL cross-language pass).
//
//
// Value marshalling at the boundary mirrors the TS reference:
//   - a param is converted ONCE to a driver-bindable arg (bindArg / driverValue); a record or a list is
//     JSON-serialized to a text param, preserving key order.
//   - a result row column is read back in the driver's own type (row.go); the difference between the drivers is
//     removed where the driver hands the value over (postgres.go), or in [scanCell].

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"strconv"
	"unicode/utf8"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// appendJSONString appends a JSON string literal NATIVELY (JS JSON.stringify form) — no encoding/json.
// The exec path (IN-list JSON params, batch rows) must carry no JSON library, so string/key escaping is
// hand-written: `"`/`\` and the C0 control chars escape; unicode is left raw (matching JSON.stringify's
// default, byte-true to the TS reference + the codegen cell's jsonEscapeInto).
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
type SQLDB interface {
	Query(query string, args ...any) (*sql.Rows, error)
	Exec(query string, args ...any) (sql.Result, error)
}

// TxDB is the transaction-capable database/sql surface (a *sql.DB satisfies all). Conn checks out ONE
// OWNED pooled connection (Phase D / #94 — the tx restructure: the runtime issues its OWN
// BEGIN/COMMIT/ROLLBACK/SET tx-control as REAL SQL strings THROUGH the seam on this one owned
// connection, so a registered middleware OBSERVES them). The tx machinery ([ExecutionContext]'s
// ConnectionFor) asserts this surface off the base db to check out the tx-owned *sql.Conn.
type TxDB interface {
	Conn(ctx context.Context) (*sql.Conn, error)
	Begin() (*sql.Tx, error)
	BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error)
}

// runtimeStatement marks the context of a statement the runtime runs, as opposed to one the host runs on the same *sql.DB.
type runtimeStatement struct{}

// asRuntimeStatement marks goCtx (nil: a background one) as the context of the runtime's statements.
func asRuntimeStatement(goCtx context.Context) context.Context {
	if goCtx == nil {
		goCtx = context.Background()
	}
	if goCtx.Value(runtimeStatement{}) != nil {
		return goCtx
	}
	return context.WithValue(goCtx, runtimeStatement{}, true)
}

// statementConn is a connection of this package: it hands back the driver's own result. dialect names the placeholder
// form the text is still to be rendered to; "" is a text that is final. The errors are already mapped
// ([mapSqliteError]).
type statementConn interface {
	query(ctx context.Context, sql, dialect string, args []any) (result, error)
	exec(ctx context.Context, sql, dialect string, args []any) (RunInfo, error)
}

// result is what a statement that yields rows answered: the driver's rows, or — a [Connection] the host supplied has
// no other — rows received already. release gives the connection back once the rows are closed; failed says the
// statement did not end well.
type result struct {
	rows     *sql.Rows
	release  func(failed bool)
	answered []wire.WireValue
}

func nothingToRelease(bool) {}

// queryOn runs a statement that yields rows on conn.
func queryOn(ctx context.Context, conn Connection, query, dialect string, args []any) (result, error) {
	if s, ok := conn.(statementConn); ok {
		return s.query(ctx, query, dialect, args)
	}
	rows, err := conn.Execute(renderPlaceholders(query, dialect), args)
	return result{answered: rows}, err
}

// execOn runs a statement that yields no rows on conn.
func execOn(ctx context.Context, conn Connection, query, dialect string, args []any) (RunInfo, error) {
	if s, ok := conn.(statementConn); ok {
		return s.exec(ctx, query, dialect, args)
	}
	return conn.Run(renderPlaceholders(query, dialect), args)
}

// executeOn runs a statement on conn and receives every row; the connection is free again when it returns.
func executeOn(ctx context.Context, conn Connection, query string, args []any) ([]wire.WireValue, error) {
	res, err := queryOn(ctx, conn, query, "", args)
	if err != nil || res.rows == nil {
		return res.answered, err
	}
	return scanRows(res)
}

// ownedConnection is ONE checked-out *sql.Conn: a transaction's, or a routed statement's.
type ownedConnection struct {
	conn  *sql.Conn
	cache *txStmtCache // the statements prepared on conn; nil when there are none to keep
}

func (c *ownedConnection) Execute(query string, args []any) ([]wire.WireValue, error) {
	return executeOn(context.Background(), c, query, args)
}

func (c *ownedConnection) Run(query string, args []any) (RunInfo, error) {
	return c.exec(context.Background(), query, "", args)
}

func (c *ownedConnection) query(ctx context.Context, query, dialect string, args []any) (result, error) {
	query = renderPlaceholders(query, dialect)
	if st := c.cache.stmtFor(ctx, query); st != nil {
		return rowsOf(st.QueryContext(ctx, args...))
	}
	return rowsOf(c.conn.QueryContext(ctx, query, args...))
}

func (c *ownedConnection) exec(ctx context.Context, query, dialect string, args []any) (RunInfo, error) {
	query = renderPlaceholders(query, dialect)
	if st := c.cache.stmtFor(ctx, query); st != nil {
		return writeSummary(st.ExecContext(ctx, args...))
	}
	return writeSummary(c.conn.ExecContext(ctx, query, args...))
}

// rowsOf and writeSummary are a driver call's outcome in the runtime's terms.
func rowsOf(rows *sql.Rows, err error) (result, error) {
	if err != nil {
		return result{}, mapSqliteError(err)
	}
	return result{rows: rows, release: nothingToRelease}, nil
}

// LastInsertId fails on a driver without one (PostgreSQL), which is not a failure of the write: its value is then 0.
func writeSummary(res sql.Result, err error) (RunInfo, error) {
	if err != nil {
		return RunInfo{}, mapSqliteError(err)
	}
	changes, err := res.RowsAffected()
	if err != nil {
		return RunInfo{}, mapSqliteError(err)
	}
	lastInsert, _ := res.LastInsertId()
	return RunInfo{Changes: changes, LastInsertRowid: lastInsert}, nil
}

// bindArgs converts a statement's params to the args the driver binds, in place. A list is a PostgreSQL array
// there and one JSON array text elsewhere; a list of tuples (a composite key set) is one JSON text on every dialect,
// because PostgreSQL expands it with json_array_elements. A nil list is an empty one. arrays says whether an arg is a
// PostgreSQL array.
func bindArgs(args []any, dialect string) (arrays bool, err error) {
	for i, v := range args {
		switch t := v.(type) {
		case nil, string, int64, bool:
			continue
		case float64:
			args[i] = wholeAsInt(t)
			continue
		case *string:
			args[i] = valueOf(t)
			continue
		case *int64:
			args[i] = valueOf(t)
			continue
		case *bool:
			args[i] = valueOf(t)
			continue
		case *float64:
			args[i] = nil
			if t != nil {
				args[i] = wholeAsInt(*t)
			}
			continue
		case wire.WireValue:
			args[i] = leafParam(t, dialect)
		case []int64:
			args[i], err = bindList(t, dialect)
		case []string:
			args[i], err = bindList(t, dialect)
		case []bool:
			args[i], err = bindList(t, dialect)
		case []float64:
			args[i], err = bindFloats(t, dialect)
		case []any:
			args[i], err = bindList(t, dialect)
		case *[]int64:
			args[i], err = bindOptional(t, dialect, bindList[int64])
		case *[]string:
			args[i], err = bindOptional(t, dialect, bindList[string])
		case *[]bool:
			args[i], err = bindOptional(t, dialect, bindList[bool])
		case *[]float64:
			args[i], err = bindOptional(t, dialect, bindFloats)
		case [][]int64:
			args[i], err = jsonList(t)
		case [][]string:
			args[i], err = jsonList(t)
		case [][]float64:
			args[i], err = jsonList(t)
		case [][]bool:
			args[i], err = jsonList(t)
		case [][]any:
			args[i], err = jsonList(t)
		}
		if err != nil {
			return false, err
		}
		arrays = arrays || pgArrayType(args[i]) != ""
	}
	return arrays, nil
}

// valueOf is what a pointer holds, as nil or a plain value: a middleware reads the args too.
func valueOf[T any](p *T) any {
	if p == nil {
		return nil
	}
	return *p
}

// wholeAsInt binds a whole number as int64 whichever numeric kind carries it ([driverValue]).
func wholeAsInt(f float64) any {
	if n, ok := wholeInt64(f); ok {
		return n
	}
	return f
}

// bindOptional binds the list an optional condition takes: its parameter is a pointer, nil when it has no value.
func bindOptional[E any](list *[]E, dialect string, bind func([]E, string) (any, error)) (any, error) {
	if list == nil {
		return nil, nil
	}
	return bind(*list, dialect)
}

func bindFloats(list []float64, dialect string) (any, error) {
	values := make([]any, len(list))
	for i, f := range list {
		values[i] = wholeAsInt(f)
	}
	return bindList(values, dialect)
}

func bindList[E any](list []E, dialect string) (any, error) {
	if dialect != "postgres" {
		return jsonList(list)
	}
	if list == nil {
		return []E{}, nil
	}
	return list, nil
}

func jsonList[E any](list []E) (any, error) {
	text, err := appendJSONList(nil, list)
	return string(text), err
}

func appendJSONList[E any](b []byte, list []E) (_ []byte, err error) {
	b = append(b, '[')
	for i, e := range list {
		if i > 0 {
			b = append(b, ',')
		}
		if b, err = appendJSONArg(b, e); err != nil {
			return nil, err
		}
	}
	return append(b, ']'), nil
}

// appendJSONFloat appends a whole float as an integer.
func appendJSONFloat(b []byte, f float64) []byte {
	if n, ok := wholeInt64(f); ok {
		return strconv.AppendInt(b, n, 10)
	}
	return strconv.AppendFloat(b, f, 'g', -1, 64)
}

// appendJSONArg appends a list's element in the form [appendJSON] gives its wire value.
func appendJSONArg(b []byte, v any) ([]byte, error) {
	switch t := v.(type) {
	case nil:
		return append(b, "null"...), nil
	case string:
		return appendJSONString(b, t), nil
	case int64:
		return strconv.AppendInt(b, t, 10), nil
	case float64:
		return appendJSONFloat(b, t), nil
	case bool:
		return strconv.AppendBool(b, t), nil
	case []int64:
		return appendJSONList(b, t)
	case []string:
		return appendJSONList(b, t)
	case []float64:
		return appendJSONList(b, t)
	case []bool:
		return appendJSONList(b, t)
	case []any:
		return appendJSONList(b, t)
	}
	return nil, fmt.Errorf("a list param holds a %T, which has no JSON form", v)
}

// driverValue converts one wire value to the arg the driver binds, once. A scalar binds as its Go value;
// a record or a list binds as its JSON text, matching TS's `JSON.stringify` (plain numbers, key insertion
// order preserved).
//
// A whole number binds as int64 whichever numeric kind carries it. go-sql-driver's binary
// prepared-statement protocol sends a float64 as DOUBLE, which MySQL rejects for an integer slot such as
// `LIMIT ?` (Error 1210); both drivers coerce int↔numeric otherwise. An integer binds exactly: widening it
// to float64 rounds an id above 2^53 to its neighbour, so `WHERE id = ?` binds a different row (#346).
func driverValue(w wire.WireValue) any {
	switch w.WireType() {
	case "string":
		return w.AsString().Got
	case "number":
		if n := w.AsInt(); n.Kind == wireProbeGot {
			return n.Got
		}
		return w.AsFloat().Got
	case "boolean":
		return w.AsBool().Got
	case "object", "array":
		return string(appendJSON(nil, w))
	}
	return nil
}

// appendJSON appends a wire value the way TS's `JSON.stringify` prints it: numbers as plain JSON numbers
// (no `$bigint`/`{float}` tag — this is the DB-payload boundary, not the conformance corpus), a whole
// float as an integer, object keys in their order.
func appendJSON(b []byte, w wire.WireValue) []byte {
	switch w.WireType() {
	case "string":
		return appendJSONString(b, w.AsString().Got)
	case "number":
		if n := w.AsInt(); n.Kind == wireProbeGot {
			return strconv.AppendInt(b, n.Got, 10)
		}
		return strconv.AppendFloat(b, w.AsFloat().Got, 'g', -1, 64)
	case "boolean":
		return strconv.AppendBool(b, w.AsBool().Got)
	case "array":
		b = append(b, '[')
		for i, e := range w.AsList().Got.Items() {
			if i > 0 {
				b = append(b, ',')
			}
			b = appendJSON(b, e)
		}
		return append(b, ']')
	case "object":
		b = append(b, '{')
		for i, f := range w.AsRow().Got.Entries() {
			if i > 0 {
				b = append(b, ',')
			}
			b = append(appendJSONString(b, f.Key), ':')
			b = appendJSON(b, f.Val)
		}
		return append(b, '}')
	}
	return append(b, "null"...)
}
