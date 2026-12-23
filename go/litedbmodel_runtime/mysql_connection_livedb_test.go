package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"sync/atomic"
	"testing"
	"time"
)

// cancelledAt is a context that is cancelled from the n-th time its Done is asked for.
type cancelledAt struct {
	context.Context
	left atomic.Int64
}

var closedDone = func() chan struct{} { c := make(chan struct{}); close(c); return c }()

func (c *cancelledAt) Done() <-chan struct{} {
	if c.left.Add(-1) < 0 {
		return closedDone
	}
	return make(chan struct{})
}

func (c *cancelledAt) Err() error {
	if c.left.Load() < 0 {
		return context.Canceled
	}
	return nil
}

// A write that returns its rows runs in a transaction of its own. Wherever it is cancelled, that transaction ends: the
// next write on the connection is saved.
func TestMysqlReturningCancelledWriteEndsItsTransactionLive(t *testing.T) {
	db, other := openMysqlReturningDSN(t, ""), openMysqlReturningDSN(t, "")
	db.SetMaxOpenConns(1)
	tbl := fmt.Sprintf("scp_mycancel_go_%d", os.Getpid())
	t.Cleanup(func() { _, _ = other.Exec("DROP TABLE IF EXISTS " + tbl) })
	_, _ = other.Exec("DROP TABLE IF EXISTS " + tbl)
	if _, err := other.Exec("CREATE TABLE " + tbl + " (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(20))"); err != nil {
		t.Fatal(err)
	}
	count := func(name string) (n int) {
		t.Helper()
		if err := other.QueryRow("SELECT COUNT(*) FROM "+tbl+" WHERE name = ?", name).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	cancelled := 0
	for n := int64(0); ; n++ {
		if n == 100 {
			t.Fatal("the write is never complete")
		}
		ctx := &cancelledAt{Context: context.Background()}
		ctx.left.Store(n)
		rows, err := db.QueryContext(ctx, "INSERT INTO "+tbl+" (name) VALUES (?) RETURNING id /*scp:pk=id;ai=id*/", "cancelled")
		if rows != nil {
			_ = rows.Close()
		}
		written := count("cancelled")
		next := fmt.Sprintf("next %d", n)
		if _, err := db.Exec("INSERT INTO "+tbl+" (name) VALUES (?)", next); err != nil {
			t.Fatalf("cancelled at %d: the next write: %v", n, err)
		}
		if got := count(next); got != 1 {
			t.Fatalf("cancelled at %d: the next write is not saved", n)
		}
		if err == nil {
			break // it ended before it was cancelled
		}
		if cancelled++; written != 0 {
			t.Errorf("cancelled at %d: %v, and the row is there", n, err)
		}
	}
	if cancelled < 4 {
		t.Errorf("cancelled at %d places, want one in each of BEGIN, the write, the read of its rows and before COMMIT", cancelled)
	}
}

// A connection the server closed while nobody used it is not handed out.
func TestMysqlConnectionTheServerClosedIsReplacedLive(t *testing.T) {
	db, admin := openMysqlReturningDSN(t, ""), openMysqlReturningDSN(t, "")
	db.SetMaxOpenConns(1)
	id := func(db *sql.DB) (id int64) {
		t.Helper()
		if err := db.QueryRow("SELECT CONNECTION_ID()").Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	before := id(db)
	if _, err := admin.Exec(fmt.Sprintf("KILL %d", before)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	if after := id(db); after == before {
		t.Errorf("connection %d is still in use", before)
	}
}
