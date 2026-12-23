// Package litedbmodel_runtime is the Go leg of the litedbmodel v2 SCP multi-language runtime
// (WS7c, #32).
//
// It is the runtime the modules `bc generate` writes call: the statements (query.go / row.go / json_rows.go), the
// context they run on (leaf_transport.go), the central execution seam + middleware (exec_context.go /
// middleware.go), connection routing / reader-writer pool / writer-sticky / per-execution tx ownership
// (connection_routing.go / exec_context.go), the dialect strategy table (dialect.go) and the render-layer
// placeholder resolution (leaf_transport.go renderPlaceholders). A generated module holds its own control flow,
// grouping and types; there is no generic IR interpreter here.
package litedbmodel_runtime

// Version is synced from package.json by scripts/sync-versions.mjs (Go = VCS tag, not a manifest
// field, so this constant is the in-source mirror the CI tag check compares against).
const Version = "2.4.0"
