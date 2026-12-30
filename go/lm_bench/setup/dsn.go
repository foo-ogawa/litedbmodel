package setup

import (
	"fmt"
	"os"
)

// The live-DB connection targets for the ORM-bench cells (#156/#157) — the SAME dockerized Postgres 16
// (:5433) the conformance live legs use, from the same TEST_* environment.
//
// So the DSN STRINGS live here, in the package that already declares itself
// the shared loader for both cells, and each cell opens them its own way.

// @implements BENCH-1
func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

// PostgresDSN builds the pgx-stdlib / libpq URL for the bench Postgres.
// @implements BENCH-1
func PostgresDSN() string {
	return fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable",
		envOr("TEST_DB_USER", "testuser"), envOr("TEST_DB_PASSWORD", "testpass"),
		envOr("TEST_DB_HOST", "localhost"), envOr("TEST_DB_PORT", "5433"),
		envOr("TEST_DB_NAME", "testdb"))
}
