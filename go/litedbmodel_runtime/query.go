package litedbmodel_runtime

import (
	"context"
	"iter"
	"slices"
	"strings"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// The functions a bc-generated module calls: one statement each, its values as ordinary arguments. Which connection
// it runs on, the middleware, the placeholder form, closing the rows and mapping a driver error are all here.

// Options is what a statement declares besides its text, its columns and its values. nil is a read of the default
// database.
type Options struct {
	// DB is the named connection the statement runs on; "" is the default one.
	DB string
	// Write is true for a write that yields rows (… RETURNING): it needs a transaction.
	Write bool
	// ByName finds each declared column by its name in the result, once per statement: for SQL whose columns are not
	// known to be the declared ones in their order.
	ByName bool
	// Limit is the runaway limit of a relation's child fetch.
	Limit *RelationCap
	// Where is the rest of a read with optional conditions.
	Where *DynamicWhere
}

// RelationCap is the number of rows a relation's child fetch may return, and the names its failure reports.
type RelationCap struct {
	Limit           int64
	Model, Relation string
}

// DynamicWhere finishes a statement whose WHERE has optional conditions: the statement's own text and values are what
// comes before them.
type DynamicWhere struct {
	Predicates []Predicate
	// Lead joins the first predicate that is not skipped: "AND" after a WHERE the text already has, else "WHERE".
	Lead string
	// Tail is the text after the WHERE (ORDER BY, LIMIT, a row lock), and TailArgs its values.
	Tail     string
	TailArgs []any
}

// Predicate is one optional condition.
type Predicate struct {
	Skip bool
	SQL  string
	Args []any
}

// Query runs a statement that yields rows, and yields them one at a time. cols are its columns in SELECT order. A
// failure is yielded once, as the last item.
//
// The rows are received as the loop goes on, so the statement holds its connection until the loop ends. Inside a
// transaction that is the only connection: a statement of the same transaction started from the loop body waits for
// the loop, which waits for it. Collect the rows first, or use [Execute], which returns once it has received them all.
// @implements FR-103, CR-001
func Query(ctx context.Context, opts *Options, sql string, cols []string, args ...any) iter.Seq2[*Row, error] {
	return func(yield func(*Row, error) bool) {
		row, err := open(ctx, opts, sql, cols, args)
		if err != nil {
			yield(nil, err)
			return
		}
		defer row.close()
		for row.next() {
			if !yield(row, nil) {
				return
			}
		}
		if err := row.end(); err != nil {
			yield(nil, err)
		}
	}
}

// QueryRow runs a statement that is declared to yield at most one row; nil is none.
// @implements FR-101, FR-104
func QueryRow(ctx context.Context, opts *Options, sql string, cols []string, args ...any) (*Row, error) {
	row, err := only(ctx, opts, sql, cols, args)
	if err != nil || row.count == 0 {
		return nil, err
	}
	if row.count > 1 {
		return nil, wrongCount("expected at most 1 row, got more")
	}
	return row, nil
}

// QueryOne runs a statement that is declared to yield exactly one row.
// @implements FR-102, FR-104
func QueryOne(ctx context.Context, opts *Options, sql string, cols []string, args ...any) (*Row, error) {
	row, err := only(ctx, opts, sql, cols, args)
	if err != nil {
		return nil, err
	}
	switch row.count {
	case 0:
		return nil, wrongCount("expected 1 row, got none (the row may have been written)")
	case 1:
		return row, nil
	}
	return nil, wrongCount("expected 1 row, got more")
}

func wrongCount(message string) error {
	return &wire.BehaviorError{Code: "OP_FAILED", Message: message}
}

// only receives every row of a statement and keeps the first.
func only(ctx context.Context, opts *Options, sql string, cols []string, args []any) (*Row, error) {
	row, err := open(ctx, opts, sql, cols, args)
	if err != nil {
		return nil, err
	}
	defer row.close()
	if row.next() {
		row.keepTimes()
		row.drain()
	}
	if err := row.end(); err != nil {
		return nil, err
	}
	return row, nil
}

// Exec runs a write that yields no rows. It needs a transaction.
func Exec(ctx context.Context, opts *Options, sql string, args ...any) (RunInfo, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return RunInfo{}, err
	}
	if err := bound.exec.checkWrite("", ""); err != nil {
		return RunInfo{}, err
	}
	sql, args, err = finish(opts, sql, args, bound.dialect)
	if err != nil {
		return RunInfo{}, err
	}
	intent := StatementIntent{Write: true, DB: opts.db()}
	if conn := bound.connectionFor(intent); conn != nil {
		return execOn(ctx, conn, sql, bound.dialect, args)
	}
	return run(ctx, bound.exec, renderPlaceholders(sql, bound.dialect), args, intent)
}

// open runs a statement and returns the row its rows are read through.
func open(ctx context.Context, opts *Options, sql string, cols []string, args []any) (*Row, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return nil, err
	}
	if opts != nil && opts.Write {
		if err := bound.exec.checkWrite("", ""); err != nil {
			return nil, err
		}
	}
	sql, args, err = finish(opts, sql, args, bound.dialect)
	if err != nil {
		return nil, err
	}
	intent := StatementIntent{DB: opts.db()}
	if opts != nil {
		intent.Write = opts.Write
	}
	var res result
	if conn := bound.connectionFor(intent); conn != nil {
		res, err = queryOn(ctx, conn, sql, bound.dialect, args)
	} else {
		res.answered, err = execute(ctx, bound.exec, renderPlaceholders(sql, bound.dialect), args, intent)
	}
	if err != nil {
		return nil, err
	}
	row := newRow(res, cols)
	if opts == nil {
		return row, nil
	}
	row.limit = opts.Limit
	if row.rows != nil && opts.ByName {
		names, err := row.rows.Columns()
		if err != nil {
			row.close()
			return nil, mapSqliteError(err)
		}
		row.place(names, cols)
	}
	return row, nil
}

// connectionFor is the connection a statement runs on; nil when a middleware sees it, and it goes through [Execute] /
// [Run].
func (b leafBinding) connectionFor(intent StatementIntent) Connection {
	switch {
	case b.exec.middleware.mayHook():
		return nil
	case b.conn != nil && intent.DB == "":
		return b.conn
	}
	return b.exec.ConnectionFor(intent)
}

// fixedConnection is the connection every statement of exec that names no database runs on: the transaction's, or the
// primary db. nil when it is decided per statement (reader/writer routing).
func fixedConnection(exec *ExecutionContext) Connection {
	switch {
	case exec.pinned != nil:
		return exec.pinned
	case exec.routing != nil || exec.db == nil:
		return nil
	}
	return newDBConnection(exec.db)
}

func (o *Options) db() string {
	if o == nil {
		return ""
	}
	return o.DB
}

// finish is the steps that need a statement's values: the optional conditions are assembled, the values become the
// driver's, and a PostgreSQL array whose type the statement leaves open gets it.
func finish(opts *Options, sql string, args []any, dialect string) (string, []any, error) {
	if opts != nil && opts.Where != nil {
		sql, args = opts.Where.assemble(sql, args)
	}
	arrays, err := bindArgs(args, dialect)
	if err == nil && arrays {
		sql = resolvePgArrayCasts(sql, args)
	}
	return sql, args, err
}

// assemble joins the conditions that are not skipped to the statement's head, and its tail after them. Nothing is
// located in the text: the head ends where the WHERE does, because the emitter's SELECT builder split it there.
// @implements FR-708
func (w *DynamicWhere) assemble(head string, args []any) (string, []any) {
	var sql strings.Builder
	sql.WriteString(head)
	args = slices.Clip(args)
	joint := " " + w.Lead + " "
	for _, p := range w.Predicates {
		if p.Skip {
			continue
		}
		sql.WriteString(joint)
		sql.WriteString(p.SQL)
		args = append(args, p.Args...)
		joint = " AND "
	}
	sql.WriteString(w.Tail)
	return sql.String(), append(args, w.TailArgs...)
}
