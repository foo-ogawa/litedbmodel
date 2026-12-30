package litedbmodel_runtime

import "testing"

// A COMMIT / ROLLBACK ends the transaction of its connection only in the forms that end it: one AND CHAIN opens the
// next, one to a savepoint (with or without WORK and SAVEPOINT) leaves it open.
// @verifies TX-10
func TestATransactionControlStatementSaysWhetherATransactionIsOpen(t *testing.T) {
	for _, c := range []struct {
		sql    string
		effect int
	}{
		{"BEGIN", 1},
		{"start transaction read only", 1},
		{"COMMIT", -1},
		{"commit work;", -1},
		{"ROLLBACK", -1},
		{"ROLLBACK WORK AND NO CHAIN", -1},
		{"COMMIT AND CHAIN", 1},
		{"ROLLBACK AND CHAIN", 1},
		{"ROLLBACK TO x", 0},
		{"ROLLBACK TO SAVEPOINT x", 0},
		{"ROLLBACK WORK TO x", 0},
		{"ROLLBACK WORK TO SAVEPOINT x", 0},
		{"COMMIT RELEASE", 0},
		{"SAVEPOINT x", 0},
		{"SET NAMES utf8mb4", 0},
	} {
		if got := txControlEffect(c.sql); got != c.effect {
			t.Errorf("%s: %d, want %d", c.sql, got, c.effect)
		}
	}
}
