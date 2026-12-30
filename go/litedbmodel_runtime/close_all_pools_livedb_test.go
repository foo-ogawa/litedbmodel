package litedbmodel_runtime

import (
	"os"
	"testing"
)

// @verifies CONF-4-01, CONF-4, FR-041-01
func TestCloseAllPoolsLive_postgres(t *testing.T) {
	if os.Getenv("LITEDBMODEL_TX_ISOLATION") != "1" {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	closesAllPools(t, pgConfOf(t))
}
