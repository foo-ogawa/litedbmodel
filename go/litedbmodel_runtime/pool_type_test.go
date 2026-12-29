package litedbmodel_runtime_test

import (
	"database/sql"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"

	_ "modernc.org/sqlite"
)

// An application names the type of the pool NewSQLDBPool returns, in a variable or a field of its own.
// @verifies CRUD-4-1
func TestSQLDBPoolIsATypeAnApplicationNames(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer db.Close()
	var pool *litedbmodel_runtime.SQLDBPool = litedbmodel_runtime.NewSQLDBPool(db, 0)
	if conn, err := pool.Acquire(); err != nil {
		t.Fatalf("acquire: %v", err)
	} else if err := pool.Release(conn, false); err != nil {
		t.Fatalf("release: %v", err)
	}
}
