package litedbmodel_runtime

import (
	"context"
	"errors"
	"reflect"
	"testing"
)

// InTransaction says whether the context is in a transaction of the database, whatever is open on another.
// @verifies TX-10, TX-10-02, MDB-1-01
func TestInTransactionIsOfTheDatabaseAsked(t *testing.T) {
	resetDBModel(t)
	if DBModel.InTransaction(context.Background()) {
		t.Error("nothing is configured")
	}
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: sqliteFileWithRows(t)}, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	a, err := DBModel.CreateDBBase(DBConfig{Driver: "sqlite", Database: sqliteFileWithRows(t)}, DBConfigOptions{Connection: "a"})
	if err != nil {
		t.Fatal(err)
	}
	var seen [][2]bool
	now := func(ctx context.Context) error {
		seen = append(seen, [2]bool{DBModel.InTransaction(ctx), a.InTransaction(ctx)})
		return nil
	}
	_ = now(context.Background()) // outside a request
	undo := errors.New("undo")
	err = Middleware.Run(context.Background(), func(ctx context.Context) error {
		_ = now(ctx)
		if err := DBModel.WithWriter(ctx, now); err != nil {
			return err
		}
		if err := a.Transaction(ctx, func(tx context.Context) error {
			_ = now(tx)
			if err := DBModel.Transaction(tx, now); err != nil {
				return err
			}
			return now(tx)
		}); err != nil {
			return err
		}
		if err := DBModel.Transaction(ctx, func(tx context.Context) error {
			_ = now(tx)
			return undo
		}); !errors.Is(err, undo) {
			t.Errorf("the failure of the function: %v", err)
		}
		return now(ctx)
	})
	if err != nil {
		t.Fatal(err)
	}
	no, both := [2]bool{}, [2]bool{true, true}
	if want := [][2]bool{no, no, no, {false, true}, both, {false, true}, {true, false}, no}; !reflect.DeepEqual(seen, want) {
		t.Errorf("seen %v, want %v", seen, want)
	}
}
