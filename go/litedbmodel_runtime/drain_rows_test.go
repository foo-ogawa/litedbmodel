package litedbmodel_runtime

import (
	"database/sql/driver"
	"io"
	"testing"
)

// reusingRows hands every row's bytes in ONE buffer, as go-sql-driver/mysql does with its read buffer.
type reusingRows struct {
	values []string
	buf    []byte
}

func (r *reusingRows) Columns() []string { return []string{"id"} }
func (r *reusingRows) Close() error      { return nil }
func (r *reusingRows) Next(dest []driver.Value) error {
	if len(r.values) == 0 {
		return io.EOF
	}
	r.buf = append(r.buf[:0], r.values[0]...)
	r.values = r.values[1:]
	dest[0] = r.buf
	return nil
}

// A drained row keeps its own bytes: the next read on the connection overwrites the driver's.
func TestDrainRowsKeepsEachRowsBytes(t *testing.T) {
	read, err := drainRows(&reusingRows{values: []string{"aaaa", "bbbb"}, buf: make([]byte, 0, 4)})
	if err != nil {
		t.Fatal(err)
	}
	for i, want := range []string{"aaaa", "bbbb"} {
		if got := string(read.rows[i][0].([]byte)); got != want {
			t.Fatalf("row %d = %q, want %q", i, got, want)
		}
	}
}
