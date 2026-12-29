package litedbmodel_runtime

import (
	"testing"
)

// ── render-layer placeholder resolution (the leaf transport's `?`→`$N` step) ────

// @verifies SQL-1
func TestRenderPlaceholdersQuoteAware(t *testing.T) {
	if got := renderPlaceholders("SELECT '?' AS q WHERE a = ?", "postgres"); got != "SELECT '?' AS q WHERE a = $1" {
		t.Errorf("quote-aware PG: got %q", got)
	}
	if got := renderPlaceholders("a = ? AND b = ?", "sqlite"); got != "a = ? AND b = ?" {
		t.Errorf("sqlite untouched: got %q", got)
	}
}
