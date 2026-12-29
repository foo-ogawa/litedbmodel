package litedbmodel_runtime

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

// The main configuration takes one connection and waits a second; the writer, another file, leaves both out.
// @verifies FR-041-03, FR-041-05, FR-041-06
func TestARequestWaitsForTheConnectionsOfTheWriterAsTheMainConfigurationSays_sqlite(t *testing.T) {
	resetDBModel(t)
	file := func(name string) DBConfig {
		return DBConfig{Driver: "sqlite", Database: filepath.Join(t.TempDir(), name)}
	}
	config, writer := file("main.db"), file("writer.db")
	hold := func(then func()) error {
		return Middleware.Run(context.Background(), func(ctx context.Context) error {
			return DBModel.Transaction(ctx, func(context.Context) error { then(); return nil })
		})
	}
	// second is what a second request gets while a first one holds a connection of the writer.
	second := func(max int) (failure error, waited time.Duration) {
		one := 1
		config.Max, config.Timeout = &max, &one
		if err := DBModel.SetConfig(config, DBConfigOptions{WriterConfig: &writer}); err != nil {
			t.Fatal(err)
		}
		if err := hold(func() {
			start := time.Now()
			failure = hold(func() {})
			waited = time.Since(start)
		}); err != nil {
			t.Fatal(err)
		}
		return failure, waited
	}
	if failure, waited := second(1); failure == nil || waited < 900*time.Millisecond || waited > 3*time.Second {
		t.Errorf("with one connection: %v after %v, want a failure after 1s", failure, waited)
	}
	if failure, _ := second(2); failure != nil {
		t.Errorf("with two connections: %v", failure)
	}
}

// @verifies TX-12-01
func TestARequestWaitsForTheOneConnectionOfADatabaseInMemory_sqlite(t *testing.T) {
	resetDBModel(t)
	one, idle := 1, 100
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: ":memory:", Timeout: &one, IdleTimeoutMillis: &idle}, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	request := func(statement string, then func()) error {
		return Middleware.Run(context.Background(), func(ctx context.Context) error {
			_, err := DBModel.Execute(ctx, statement, nil)
			then()
			return err
		})
	}
	const read = "SELECT id FROM kept"
	var failure error
	var waited time.Duration
	if err := request("CREATE TABLE kept (id INT)", func() {
		start := time.Now()
		failure = request(read, func() {})
		waited = time.Since(start)
	}); err != nil {
		t.Fatal(err)
	}
	if failure == nil || waited < 900*time.Millisecond || waited > 3*time.Second {
		t.Errorf("a request at the same time: %v after %v, want a failure after 1s", failure, waited)
	}
	time.Sleep(1500 * time.Millisecond) // longer than an unused connection stays open
	if err := request(read, func() {}); err != nil {
		t.Errorf("the next request: %v", err)
	}
}

// @verifies FR-041-07
func TestAConnectionNotUsedForTheTimeThatIsSetIsClosed_sqlite(t *testing.T) {
	resetDBModel(t)
	config := func(name string, idle int) DBConfig {
		return DBConfig{Driver: "sqlite", Database: filepath.Join(t.TempDir(), name), IdleTimeoutMillis: &idle}
	}
	if err := DBModel.SetConfig(config("closed.db", 100), DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	base, err := DBModel.CreateDBBase(config("kept.db", 60_000), DBConfigOptions{Connection: "kept"})
	if err != nil {
		t.Fatal(err)
	}
	// opened is how many connections each database has open, after a statement on it when use is set.
	opened := func(use bool) (closed, kept int) {
		if err := Middleware.Run(context.Background(), func(ctx context.Context) error {
			first, err := DBModel.Pool(ctx)
			if err != nil {
				return err
			}
			second, err := base.Pool(ctx)
			if err != nil {
				return err
			}
			if use {
				if _, err = DBModel.Execute(ctx, "SELECT 1", nil); err == nil {
					_, err = base.Execute(ctx, "SELECT 1", nil)
				}
			}
			closed, kept = first.Stats().OpenConnections, second.Stats().OpenConnections
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return closed, kept
	}
	if closed, kept := opened(true); closed != 1 || kept != 1 {
		t.Fatalf("%d and %d connections in the request, want 1 of each", closed, kept)
	}
	time.Sleep(2500 * time.Millisecond) // database/sql looks once a second
	if closed, kept := opened(false); closed != 0 || kept != 1 {
		t.Errorf("%d and %d connections open, want none after 100 ms and 1 within 60 s", closed, kept)
	}
}
