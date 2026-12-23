package litedbmodel_runtime

import (
	"bytes"
	"context"
	"database/sql/driver"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/stdlib"
)

// The PostgreSQL connections of this package. pgx's database/sql driver reads a date or a timestamp into a time.Time,
// which drops the session's offset and cannot hold every value the server can, and widens a real to its binary value.
// For a statement of the runtime these connections read the server's own text instead, column by column as it arrives.
// A statement the host runs on the same *sql.DB reads pgx's values.

// pgConnector is pgx's connector with every connection wrapped in [pgConnection].
type pgConnector struct{ driver.Connector }

func (c pgConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return &pgConnection{conn.(*stdlib.Conn)}, nil
}

type pgConnection struct{ *stdlib.Conn }

// inFailedTransaction reports that a statement of the PostgreSQL transaction open on conn failed and no savepoint undid
// it. The server answers its COMMIT with a ROLLBACK and no error, so it is asked before the COMMIT, of what pgx keeps
// from the server's last answer. A connection of another driver, or one the host wrapped, does not tell: false.
func inFailedTransaction(conn Connection) (failed bool) {
	owned, ok := conn.(*ownedConnection)
	if !ok {
		return false
	}
	_ = owned.conn.Raw(func(driverConn any) error {
		if c, ok := driverConn.(*pgConnection); ok {
			driverConn = c.Conn
		}
		if c, ok := driverConn.(*stdlib.Conn); ok {
			failed = c.Conn().PgConn().TxStatus() == 'E'
		}
		return nil
	})
	return failed
}

func (c *pgConnection) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	st, err := c.Conn.PrepareContext(ctx, query)
	if err != nil {
		return nil, err
	}
	return &pgStatement{Stmt: st.(*stdlib.Stmt), conn: c, query: query}, nil
}

// pgStatement is a prepared statement: pgx finds it by its text.
type pgStatement struct {
	*stdlib.Stmt
	conn  *pgConnection
	query string
}

func (s *pgStatement) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	return s.conn.QueryContext(ctx, s.query, args)
}

// pgFormats asks for the binary form of the types [pgReaders] reads; every other type comes as text.
var pgFormats = pgx.QueryResultFormatsByOID{
	pgtype.BoolOID:   pgx.BinaryFormatCode,
	pgtype.ByteaOID:  pgx.BinaryFormatCode,
	pgtype.Int2OID:   pgx.BinaryFormatCode,
	pgtype.Int4OID:   pgx.BinaryFormatCode,
	pgtype.Int8OID:   pgx.BinaryFormatCode,
	pgtype.OIDOID:    pgx.BinaryFormatCode,
	pgtype.XIDOID:    pgx.BinaryFormatCode,
	pgtype.CIDOID:    pgx.BinaryFormatCode,
	pgtype.Float4OID: pgx.BinaryFormatCode,
	pgtype.Float8OID: pgx.BinaryFormatCode,
}

// pgReader reads one value of a column; it is chosen once per column of a result.
type pgReader func([]byte) (driver.Value, error)

var pgReaders = map[uint32]pgReader{
	pgtype.BoolOID:  func(b []byte) (driver.Value, error) { return b[0] != 0, nil },
	pgtype.ByteaOID: func(b []byte) (driver.Value, error) { return bytes.Clone(b), nil },
	pgtype.Int2OID:  func(b []byte) (driver.Value, error) { return int64(int16(binary.BigEndian.Uint16(b))), nil },
	pgtype.Int4OID:  func(b []byte) (driver.Value, error) { return int64(int32(binary.BigEndian.Uint32(b))), nil },
	pgtype.Int8OID:  func(b []byte) (driver.Value, error) { return int64(binary.BigEndian.Uint64(b)), nil },
	pgtype.OIDOID:   pgUint32,
	pgtype.XIDOID:   pgUint32,
	pgtype.CIDOID:   pgUint32,
	pgtype.Float4OID: func(b []byte) (driver.Value, error) {
		return float4Value(math.Float32frombits(binary.BigEndian.Uint32(b))), nil
	},
	pgtype.Float8OID: func(b []byte) (driver.Value, error) {
		return math.Float64frombits(binary.BigEndian.Uint64(b)), nil
	},
}

// pgTextReaders reads the same types on a connection that is configured to receive only text (the simple protocol).
var pgTextReaders = map[uint32]pgReader{
	pgtype.BoolOID:   func(b []byte) (driver.Value, error) { return b[0] == 't', nil },
	pgtype.ByteaOID:  func(b []byte) (driver.Value, error) { return hex.DecodeString(strings.TrimPrefix(string(b), `\x`)) },
	pgtype.Int2OID:   pgInt,
	pgtype.Int4OID:   pgInt,
	pgtype.Int8OID:   pgInt,
	pgtype.OIDOID:    pgInt,
	pgtype.XIDOID:    pgInt,
	pgtype.CIDOID:    pgInt,
	pgtype.Float4OID: pgFloat,
	pgtype.Float8OID: pgFloat,
}

func pgUint32(b []byte) (driver.Value, error) { return int64(binary.BigEndian.Uint32(b)), nil }
func pgInt(b []byte) (driver.Value, error)    { return strconv.ParseInt(string(b), 10, 64) }
func pgFloat(b []byte) (driver.Value, error)  { return strconv.ParseFloat(string(b), 64) }
func pgText(b []byte) (driver.Value, error)   { return string(b), nil }

func (c *pgConnection) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	if ctx.Value(runtimeStatement{}) == nil {
		return c.Conn.QueryContext(ctx, query, args)
	}
	conn := c.Conn.Conn()
	if conn.IsClosed() {
		return nil, driver.ErrBadConn
	}
	values := make([]any, 1+len(args))
	values[0] = pgFormats
	for i, a := range args {
		values[1+i] = a.Value
	}
	rows, err := conn.Query(ctx, query, values...)
	if err != nil {
		if pgconn.SafeToRetry(err) {
			return nil, driver.ErrBadConn // the statement was not sent: database/sql takes another connection
		}
		return nil, err
	}
	// The columns are known once the first row, or the end, has arrived.
	more := rows.Next()
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	fields := rows.FieldDescriptions()
	r := &pgRows{rows: rows, first: true, more: more, names: make([]string, len(fields)), readers: make([]pgReader, len(fields))}
	for i, f := range fields {
		r.names[i] = f.Name
		readers := pgReaders
		if f.Format == pgx.TextFormatCode {
			readers = pgTextReaders
		}
		if r.readers[i] = readers[f.DataTypeOID]; r.readers[i] == nil {
			r.readers[i] = pgText
		}
	}
	return r, nil
}

// pgRows is a result whose columns are read by the readers their types chose.
type pgRows struct {
	rows        pgx.Rows
	names       []string
	readers     []pgReader
	first, more bool // the first row was received before anybody asked for it
}

func (r *pgRows) Columns() []string { return r.names }

func (r *pgRows) Close() error {
	r.rows.Close()
	return r.rows.Err()
}

func (r *pgRows) Next(dest []driver.Value) error {
	if r.first {
		r.first = false
	} else {
		r.more = r.rows.Next()
	}
	if !r.more {
		if err := r.rows.Err(); err != nil {
			return err
		}
		return io.EOF
	}
	for i, raw := range r.rows.RawValues() {
		if raw == nil {
			dest[i] = nil
			continue
		}
		var err error
		if dest[i], err = r.readers[i](raw); err != nil {
			return fmt.Errorf("column %s: %w", r.names[i], err)
		}
	}
	return nil
}
