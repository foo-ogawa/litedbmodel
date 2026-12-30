package litedbmodel_runtime

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A file of SQLite has no connection to lose and no deadlock: the function of the transaction fails as with one, and
// what runs again is the same on every database.
// @verifies FR-032-02, FR-032-04
func TestATransactionRunsAgainTheTimesThatAreSet_sqlite(t *testing.T) {
	resetDBModel(t)
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: filepath.Join(t.TempDir(), "db.sqlite")}, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	options := DefaultTransactionOptions()
	options.RetryLimit, options.RetryDurationMs = 3, 40
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		if _, err := DBModel.Execute(ctx, "CREATE TABLE retry (run INT)", nil); err != nil {
			return err
		}
		// tried writes a row in each run, which then fails with the next of failures, and gives when each run began.
		tried := func(failures ...error) (at []time.Time, err error) {
			err = DBModel.Transaction(ctx, func(tx context.Context) error {
				at = append(at, time.Now())
				if _, err := DBModel.Execute(tx, fmt.Sprintf("INSERT INTO retry (run) VALUES (%d)", len(at)), nil); err != nil {
					return err
				}
				if len(at) <= len(failures) {
					return failures[len(at)-1]
				}
				return nil
			}, options)
			return at, err
		}
		lost, deadlock := errors.New("connection reset by peer"), errors.New("deadlock detected")
		at, err := tried(lost, deadlock)
		if err != nil || len(at) != 3 || at[1].Sub(at[0]) < 40*time.Millisecond || at[2].Sub(at[1]) < 80*time.Millisecond {
			t.Errorf("tried at %v: %v", at, err)
		}
		if at, err := tried(deadlock, deadlock, deadlock); err == nil || !strings.Contains(err.Error(), "deadlock detected") || len(at) != 3 {
			t.Errorf("a failure that stays: %d runs, %v", len(at), err)
		}
		rows, err := DBModel.Query(ctx, "SELECT run FROM retry", nil)
		if err == nil && (len(rows) != 1 || fmt.Sprint(rows[0]["run"]) != "3") {
			t.Errorf("the rows are %v, want the one of the third run", rows)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}
