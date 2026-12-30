package litedbmodel_runtime

// @implements CONF-1
import (
	"database/sql"
	_ "github.com/jackc/pgx/v5/stdlib" // registers the "pgx" database/sql driver
	"strings"
)

// defaultPoolSize aligns the *sql.DB pool ceiling with the read plan's default concurrency (spec).
// The bc Go RunPlan fans out the independent sibling relations of a stage onto goroutines bounded by
// plan.Concurrency (default 16), each running through the SQLDB seam; sizing the pool to match lets
// all those concurrent siblings hold a real connection at once without queueing (#40). The write-tx
// runs on ONE connection (a single *sql.Tx), so the pool ceiling never affects write serialization.
// @implements CONF-8
const defaultPoolSize = 16

// OpenPostgres opens a live Postgres via the pgx stdlib database/sql driver ($N native, RETURNING
// native). dsn e.g. "postgres://user:pass@host:port/db?sslmode=disable". The pool is sized to the
// default plan concurrency so parallel read-relation dispatch (bc#23) has connections to spend.
// @implements CONF-1
func OpenPostgres(dsn string) (*sql.DB, error) {
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(defaultPoolSize)
	if err := db.Ping(); err != nil {
		return nil, err
	}
	return db, nil
}

// txControlEffect says what a tx-control statement leaves on its connection: +1 a transaction open (BEGIN, START
// TRANSACTION, a COMMIT / ROLLBACK AND CHAIN), -1 none (COMMIT [WORK] [AND NO CHAIN], the same of ROLLBACK), 0 as it
// was (a ROLLBACK to a savepoint, a SET, a SAVEPOINT). A form of COMMIT / ROLLBACK not named here leaves it as it was,
// so a transaction open before it is seen open after it.
// @implements CRUD-4
func txControlEffect(query string) int {
	words := strings.Fields(strings.ToUpper(strings.TrimSuffix(strings.TrimSpace(query), ";")))
	if len(words) == 0 {
		return 0
	}
	switch first, rest := words[0], words[1:]; {
	case first == "BEGIN" || first == "START" && len(rest) > 0 && rest[0] == "TRANSACTION":
		return 1
	case first == "COMMIT" || first == "ROLLBACK":
		if len(rest) > 0 && rest[0] == "WORK" {
			rest = rest[1:]
		}
		switch strings.Join(rest, " ") {
		case "", "AND NO CHAIN":
			return -1
		case "AND CHAIN":
			return 1
		}
	}
	return 0
}
