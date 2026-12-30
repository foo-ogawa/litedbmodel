package main

import (
	"os"
	"testing"
)

// The corpus on the three databases. Gated behind LITEDBMODEL_TX_ISOLATION=1 like the other live legs.
func TestTheCorpusLive(t *testing.T) {
	if os.Getenv("LITEDBMODEL_TX_ISOLATION") != "1" {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433, MySQL:3307)")
	}
	t.Setenv("LITEDBMODEL_LIVEDB_VECTORS", envOr("LITEDBMODEL_LIVEDB_VECTORS", "../../../conformance/vectors-livedb/livedb.json"))
	if code := run(); code != 0 {
		t.Fatalf("the runner ends with %d: its log names each vector that failed", code)
	}
}
