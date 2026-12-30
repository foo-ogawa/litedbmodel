package litedbmodel_runtime

import "testing"

// The options record: a field it leaves NULL (or no record) keeps the default of DBModel.Transaction, the
// default the TypeScript transaction has.
// @verifies TX-10
func TestTransactionLeafOptionsKeepTheDefaults(t *testing.T) {
	d := (*F__TransactionOptions)(nil).resolved()
	if !d.RetryOnError || d.RetryLimit != 3 || d.RetryDurationMs != 200 || d.RollbackOnly {
		t.Fatalf("defaults = %+v, want retryOnError true, retryLimit 3, retryDuration 200, rollbackOnly false", d)
	}
	limit, only := int64(5), true
	o := (&F__TransactionOptions{RetryLimit: &limit, RollbackOnly: &only}).resolved()
	if !o.RetryOnError || o.RetryLimit != 5 || o.RetryDurationMs != 200 || !o.RollbackOnly {
		t.Fatalf("options = %+v, want the set fields over the defaults", o)
	}
}
