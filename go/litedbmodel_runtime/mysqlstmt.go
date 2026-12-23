package litedbmodel_runtime

import (
	"context"
	"database/sql/driver"
	"errors"
	"slices"
)

// mysqlStmt runs one statement on one connection. MySQL fixes the type of a parameter when a prepared statement first
// runs, and converts every later value to it — a decimal given as text after a float loses its digits — so the
// statement is prepared once per combination of argument types.
type mysqlStmt struct {
	conn     *scpMysqlConn
	query    string
	prepared []typedStmt // the least recently prepared first
}

// typedStmt is a prepared statement and the types its parameters have taken; mysqlNull is one that has not yet.
type typedStmt struct {
	driver.Stmt
	types []mysqlType
}

type mysqlType uint8

const (
	mysqlNull mysqlType = iota // says nothing about the type
	mysqlInt
	mysqlFloat
	mysqlBool
	mysqlText
)

func mysqlTypeOf(v driver.Value) mysqlType {
	switch v.(type) {
	case nil:
		return mysqlNull
	case int64, uint64:
		return mysqlInt
	case float64, float32:
		return mysqlFloat
	case bool:
		return mysqlBool
	}
	return mysqlText
}

// maxTypedStmts bounds the combinations kept of one statement: a FLOAT column alternates between a float and a whole
// number, which is bound as an integer.
const maxTypedStmts = 4

// prepare is PrepareContext on the base connection.
func (c *scpMysqlConn) prepare(ctx context.Context, query string) (*mysqlStmt, error) {
	s := &mysqlStmt{conn: c, query: query}
	return s, s.add(ctx)
}

func (s *mysqlStmt) add(ctx context.Context) error {
	st, err := s.conn.base.(driver.ConnPrepareContext).PrepareContext(ctx, s.query)
	if err != nil {
		return err
	}
	if len(s.prepared) == maxTypedStmts {
		_ = s.prepared[0].Close()
		s.prepared = slices.Delete(s.prepared, 0, 1)
	}
	s.prepared = append(s.prepared, typedStmt{Stmt: st, types: make([]mysqlType, st.NumInput())})
	return nil
}

// forArgs is the prepared statement whose parameters have the types of args.
func (s *mysqlStmt) forArgs(ctx context.Context, args []driver.NamedValue) (driver.Stmt, error) {
	if len(args) != s.NumInput() {
		return s.prepared[0].Stmt, nil // the driver reports the count
	}
	for _, p := range s.prepared {
		if p.accepts(args) {
			return p.Stmt, nil
		}
	}
	if err := s.add(ctx); err != nil {
		return nil, err
	}
	p := s.prepared[len(s.prepared)-1]
	p.accepts(args)
	return p.Stmt, nil
}

// accepts says whether args have the types the statement has taken, and takes the ones it had not yet.
func (p typedStmt) accepts(args []driver.NamedValue) bool {
	for i, taken := range p.types {
		if t := mysqlTypeOf(args[i].Value); t != mysqlNull && taken != mysqlNull && t != taken {
			return false
		}
	}
	for i := range p.types {
		if p.types[i] == mysqlNull {
			p.types[i] = mysqlTypeOf(args[i].Value)
		}
	}
	return true
}

func (s *mysqlStmt) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	st, err := s.forArgs(ctx, args)
	if err != nil {
		return nil, err
	}
	return st.(driver.StmtQueryContext).QueryContext(ctx, args)
}

func (s *mysqlStmt) ExecContext(ctx context.Context, args []driver.NamedValue) (driver.Result, error) {
	st, err := s.forArgs(ctx, args)
	if err != nil {
		return nil, err
	}
	return st.(driver.StmtExecContext).ExecContext(ctx, args)
}

// Exec and Query complete [driver.Stmt]; database/sql calls the forms with a context.
func (s *mysqlStmt) Exec([]driver.Value) (driver.Result, error) { return nil, errContextForm }
func (s *mysqlStmt) Query([]driver.Value) (driver.Rows, error)  { return nil, errContextForm }

var errContextForm = errors.New("mysql-scp: a statement runs through ExecContext / QueryContext")

func (s *mysqlStmt) NumInput() int { return s.prepared[0].NumInput() }

func (s *mysqlStmt) CheckNamedValue(v *driver.NamedValue) error {
	return s.prepared[0].Stmt.(driver.NamedValueChecker).CheckNamedValue(v)
}

func (s *mysqlStmt) Close() error {
	var err error
	for _, p := range s.prepared {
		err = errors.Join(err, p.Close())
	}
	s.prepared = nil
	return err
}

// maxKeptStmts is how many statements a connection keeps prepared for the callers that do not prepare them.
const maxKeptStmts = 32

// kept is the prepared statement of query, for a caller that has not prepared it: a transaction, a routed statement,
// the steps of a RETURNING. go-sql-driver prepares such a statement and closes it again on every call; the connection keeps
// the most recent ones instead. A connection runs one statement at a time, so none of them has open rows here.
func (c *scpMysqlConn) kept(ctx context.Context, query string) (*mysqlStmt, error) {
	for i, s := range c.stmts {
		if s.query == query {
			if last := len(c.stmts) - 1; i != last {
				copy(c.stmts[i:], c.stmts[i+1:])
				c.stmts[last] = s
			}
			return s, nil
		}
	}
	s, err := c.prepare(ctx, query)
	if err != nil {
		return nil, err
	}
	if len(c.stmts) == maxKeptStmts {
		_ = c.stmts[0].Close()
		c.stmts = slices.Delete(c.stmts, 0, 1)
	}
	c.stmts = append(c.stmts, s)
	return s, nil
}

func (c *scpMysqlConn) queryKept(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	s, err := c.kept(ctx, query)
	if err != nil {
		return nil, err
	}
	return s.QueryContext(ctx, args)
}

func (c *scpMysqlConn) execKept(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	s, err := c.kept(ctx, query)
	if err != nil {
		return nil, err
	}
	return s.ExecContext(ctx, args)
}
