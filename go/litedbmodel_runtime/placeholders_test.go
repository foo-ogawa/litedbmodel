package litedbmodel_runtime

import (
	"os"
	"strings"
	"testing"
)

// TestPlaceholderVectors: which `?` of a SQL text is a placeholder, over the vectors every runtime agrees
// on (one per line: the text, a tab, its PostgreSQL render; U+2424 stands for a newline).
// @verifies SQL-1, GEN-15-01
func TestPlaceholderVectors(t *testing.T) {
	raw, err := os.ReadFile("../../conformance/vectors/placeholders.tsv")
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(strings.ReplaceAll(string(raw), "␤", "\r")), "\n")
	if len(lines) < 25 {
		t.Fatalf("read %d vectors", len(lines))
	}
	for _, line := range lines {
		text, rendered, ok := strings.Cut(strings.ReplaceAll(line, "\r", "\n"), "\t")
		if !ok {
			t.Fatalf("not a vector: %q", line)
		}
		t.Run(text, func(t *testing.T) {
			if got := renderPlaceholders(text, "postgres"); got != rendered {
				t.Errorf("postgres render: got %q, want %q", got, rendered)
			}
			if got := renderPlaceholders(text, "mysql"); got != text {
				t.Errorf("mysql render: got %q, want the text unchanged", got)
			}
		})
	}
}
