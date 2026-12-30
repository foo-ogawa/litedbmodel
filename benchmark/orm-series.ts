// ════════════════════════════════════════════════════════════════════════════
// ORM-comparison SERIES axis — the SSoT
// ════════════════════════════════════════════════════════════════════════════
//
// SINGLE source of truth for the series axis of the ORM-vs-ORM bench: the `ORM` values that appear in
// benchmark/results/benchmark-results.csv, the order the generated docs display them in, which of them
// are litedbmodel's own, and which one every other series is measured against.
//
// `crosslang/libs/report.ts` labels its CSV rows from here, `generate-chart.ts` draws them and `embeds/index.ts`
// tabulates them — one edit renames a series everywhere. A series name that lives in more than one of
// those files is a name that can be renamed in one and left stale in the others.
//
// Pure constants — names, order and the baseline only. Colours belong to the chart renderer.
//
// No identifier here starts with `LITEDBMODEL_`: that prefix is the live-DB skip-gate namespace
// (`livedb-gates.mjs` GATE_PATTERN), and a constant spelled that way makes any test importing it look
// like a live-DB leg that CI never opens a gate for.

/** litedbmodel v2's imperative DBModel path: builds its SQL per call. */
// @implements BENCH-3
export const RUNTIME_SERIES = 'litedbmodel (runtime)';
/** litedbmodel v2's bc-generated static module: the same authored @behavior source, compiled. */
// @implements BENCH-3
export const CODEGEN_SERIES = 'litedbmodel (codegen)';

/** The ORMs litedbmodel is measured against. */
// @implements BENCH-3
export const KYSELY = 'Kysely';
// @implements BENCH-3
export const DRIZZLE = 'Drizzle';
// @implements BENCH-3
export const TYPEORM = 'TypeORM';
// @implements BENCH-3
export const PRISMA = 'Prisma';

/** Every measured series, in the order the generated table and chart display them. */
// @implements BENCH-3
export const ORM_SERIES = [
  RUNTIME_SERIES,
  CODEGEN_SERIES,
  KYSELY,
  DRIZZLE,
  TYPEORM,
  PRISMA,
] as const;

// @implements BENCH-3
export type OrmSeries = (typeof ORM_SERIES)[number];

/** litedbmodel's own series — its two v2 execution modes, both charted, never collapsed to one number. */
// @implements BENCH-3
export const SUBJECT_SERIES: readonly OrmSeries[] = [RUNTIME_SERIES, CODEGEN_SERIES];

/**
 * The series the chart normalises against: every bar is `median / baseline median` of the SAME
 * operation, so this series reads 1.00x in every operation and the others read as multiples of it.
 */
// @implements BENCH-3
export const BASELINE_SERIES: OrmSeries = RUNTIME_SERIES;
