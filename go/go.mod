module github.com/foo-ogawa/litedbmodel/go/v2

go 1.25.0

retract [v2.0.0, v2.3.12] // 接続の設定・値の読み書きの不具合を v2.4.0 で直した

// behavior-contracts (Go module): the litedbmodel SCP runtime delegates the CLOSED
// Expression-IR evaluation to the shared common core, mirroring the TS reference's npm
// dependency. Pinned to the PUBLISHED VCS tag `go/v<version>` required below (NO local `replace`
// onto a sibling checkout — the no-local-deps gate forbids it).
//
// behavior-contracts is a PRIVATE repo: resolving it needs GOPRIVATE + authenticated git
// access (see .github/workflows/ci.yml, mirroring graphddb's go build).
require github.com/foo-ogawa/behavior-contracts/go v0.13.34

require (
	github.com/go-sql-driver/mysql v1.10.0
	github.com/jackc/pgx/v5 v5.10.0
	modernc.org/sqlite v1.50.0
)

require (
	filippo.io/edwards25519 v1.2.0 // indirect
	github.com/dustin/go-humanize v1.0.1 // indirect
	github.com/google/uuid v1.6.0 // indirect
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/puddle/v2 v2.2.2 // indirect
	github.com/mattn/go-isatty v0.0.20 // indirect
	github.com/ncruces/go-strftime v1.0.0 // indirect
	github.com/remyoudompheng/bigfft v0.0.0-20230129092748-24d4a6f8daec // indirect
	golang.org/x/sync v0.22.0 // indirect
	golang.org/x/sys v0.44.0 // indirect
	golang.org/x/text v0.41.0 // indirect
	modernc.org/libc v1.72.0 // indirect
	modernc.org/mathutil v1.7.1 // indirect
	modernc.org/memory v1.11.0 // indirect
)
