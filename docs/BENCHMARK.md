# Performance Benchmark

<!--@embedoc:explanation id="DOC-101"-->
| Compared | What it shows |
|---|---|
| Hand-written SQL with the driver | the baseline |
| Query builders: Kysely, Drizzle | type-safe query building and execution |
| High-level ORMs: Prisma, TypeORM, litedbmodel (`DBModel` and generated code) | a high-level ORM |

Each library is used through its ordinary API: the library writes the SQL of a relation read, and that SQL is compared as
it is sent. A form where you compose several queries and join their results yourself is not included. SQL optimized by hand
is a different comparison and is not part of this one.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-48"-->
Benchmark comparing litedbmodel with Prisma, Kysely, Drizzle, and TypeORM on PostgreSQL.
<!--@embedoc:end-->

<!--@embedoc:benchmark_version-->
**Version:** litedbmodel **2.2.3**
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-49"-->
> Measured on PostgreSQL 16 · Apple Silicon (arm64).
> Every table and the chart on this page are **regenerated from `benchmark/results/benchmark-results.csv`**
> (`npx embedoc build` for the tables, `npm run chart` for the SVG) — the numbers here are machine-derived,
> never hand-edited. litedbmodel's two v2 execution modes (`runtime`, `codegen`) are shown as separate series.

Based on [Prisma's official orm-benchmarks](https://github.com/prisma/orm-benchmarks) methodology.  
Reference: [Kysely performance comparison article](https://izanami.dev/post/1e3fa298-252c-4f6e-8bcc-b225d53c95fb)

---
<!--@embedoc:end-->

## Standard Operations Benchmark

<!--@embedoc:explanation id="DOC-50"-->
**Test Environment:**
- PostgreSQL 16 (Docker, local - no network latency)
- Node.js v24 — **native arm64 (Apple Silicon)**, not x86_64/Rosetta
- **5 rounds × 50 iterations = 250 total per ORM**
- Interleaved execution to reduce environmental variance
- **All write operations use transactions for fair comparison**
- 1,000 users, 5,500 posts seed data
- Metrics: **Median** (primary), IQR, StdDev
<!--@embedoc:end-->

### Visual Comparison

<!--@embedoc:explanation id="DOC-51"-->
![ORM Benchmark Chart](./benchmark-chart.svg)
<!--@embedoc:end-->

### Results Table (Median, all write ops use transactions)

<!--@embedoc:benchmark_table-->
| Operation | litedbmodel (runtime) | litedbmodel (codegen) | Kysely | Drizzle | TypeORM | Prisma |
| --- | --- | --- | --- | --- | --- | --- |
| Find all (limit 100) | **0.48ms** 🏆 | 0.69ms | 0.92ms | 0.58ms | 0.74ms | 1.16ms |
| Filter, paginate & sort | **0.68ms** 🏆 | **0.69ms** 🏆 | 0.75ms | 0.93ms | 1.00ms | 0.97ms |
| Nested find all (include posts) | 2.39ms | **2.25ms** 🏆 | 3.09ms | 3.01ms | 6.41ms | 9.61ms |
| Find first | 0.38ms | 0.39ms | **0.33ms** 🏆 | 0.52ms | 0.52ms | 0.53ms |
| Nested find first (include posts) | **0.68ms** 🏆 | 0.88ms | 0.86ms | 0.85ms | 0.80ms | 0.98ms |
| Find unique (by email) | 0.41ms | **0.35ms** 🏆 | 0.43ms | 0.47ms | 0.58ms | 0.61ms |
| Nested find unique (include posts) | 0.89ms | 0.92ms | **0.81ms** 🏆 | 0.85ms | 1.36ms | 0.92ms |
| Create | 0.80ms | **0.40ms** 🏆 | 0.89ms | 1.07ms | 0.84ms | 1.03ms |
| Nested create (with post) | **1.00ms** 🏆 | 1.17ms | 1.01ms | 1.22ms | 1.40ms | 1.77ms |
| Update | 0.84ms | **0.40ms** 🏆 | 0.89ms | 0.76ms | 0.75ms | 1.20ms |
| Nested update (update user + post) | 1.22ms | 1.21ms | 1.22ms | 1.16ms | **1.14ms** 🏆 | 2.26ms |
| Upsert | 1.03ms | **0.42ms** 🏆 | 0.84ms | 1.05ms | 1.15ms | 1.92ms |
| Nested upsert (user + post) | 1.49ms | 1.23ms | **1.10ms** 🏆 | 1.39ms | 1.29ms | 2.09ms |
| Delete | 1.24ms | **1.06ms** 🏆 | 1.22ms | 1.28ms | 1.27ms | 1.49ms |
| Create Many (10 records) | 1.10ms | **0.57ms** 🏆 | 0.94ms | 1.03ms | 1.36ms | 1.19ms |
| Upsert Many (10 records) | 1.45ms | **0.66ms** 🏆 | 1.07ms | 1.51ms | 1.57ms | 9.64ms |
| Update Many (10 different values) | 1.20ms | **0.44ms** 🏆 | 2.42ms | 2.42ms | 2.60ms | 4.83ms |
| Nested relations (100→1000→10000) | **14.83ms** 🏆 | 18.11ms | 20.86ms | 20.51ms | 72.09ms | 82.82ms |
| Nested relations (composite key) | 29.00ms | **23.26ms** 🏆 | N/A | 78.53ms | 58.94ms | 82.63ms |
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-52"-->
*All write operations wrapped in transactions for fair comparison across all ORMs.*
<!--@embedoc:end-->
