package litedbmodel_runtime

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

// closesAllPools configures a default and a named database of one kind, uses both, and closes all pools:
// no connection of them stays open, a statement fails as before SetConfig, and SetConfig configures again.
func closesAllPools(t *testing.T, config DBConfig) {
	t.Helper()
	resetDBModel(t)
	if err := DBModel.SetConfig(config, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := DBModel.CreateDBBase(config, DBConfigOptions{Connection: "second"}); err != nil {
		t.Fatal(err)
	}
	selectOne := func() error {
		return Middleware.Run(context.Background(), func(ctx context.Context) error {
			second := "second"
			if _, err := RunSQL(ctx, "SELECT 1", nil, nil); err != nil {
				return err
			}
			_, err := RunSQL(ctx, "SELECT 1", nil, &second)
			return err
		})
	}
	if err := selectOne(); err != nil {
		t.Fatal(err)
	}
	var pools []*SQLDBPool
	for _, name := range []string{"", "second"} {
		pair, err := dbModelCur.routing.registry.PairFor(name)
		if err != nil {
			t.Fatal(err)
		}
		pool := pair.Reader.(*SQLDBPool)
		if pool.db.Stats().OpenConnections == 0 {
			t.Fatalf("database %q has no open connection before the close", name)
		}
		pools = append(pools, pool)
	}

	if err := CloseAllPools(); err != nil {
		t.Fatal(err)
	}
	for i, pool := range pools {
		if n := pool.db.Stats().OpenConnections; n != 0 {
			t.Fatalf("pool %d: %d connections open after CloseAllPools", i, n)
		}
	}
	if err := selectOne(); err == nil || !strings.Contains(err.Error(), "no database configured") {
		t.Fatalf("after CloseAllPools: %v, want the failure of no database configured", err)
	}
	if err := CloseAllPools(); err != nil {
		t.Fatalf("a second CloseAllPools: %v", err)
	}
	if err := DBModel.SetConfig(config, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		_, err := RunSQL(ctx, "SELECT 1", nil, nil)
		return err
	}); err != nil {
		t.Fatalf("configured again: %v", err)
	}
}

// @verifies CONF-4-01, CONF-4, FR-041-01
func TestCloseAllPools_sqlite(t *testing.T) {
	closesAllPools(t, DBConfig{Driver: "sqlite", Database: filepath.Join(t.TempDir(), "close.db")})
}
