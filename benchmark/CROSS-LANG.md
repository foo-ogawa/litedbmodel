# Cross-language ORM benchmark

Each language runs the SAME 19 ORM-comparison ops through TWO surfaces against the same database:
**native** = the litedbmodel-generated module over the shipped runtime; **sdk** = the same logical
operation hand-written against the raw driver, litedbmodel not in the path. Both bind params for reads
and writes alike and reuse their prepared statements. The native modules of all three languages are
generated from one TypeScript model declaration.

Only the hand-written driver columns (`sdk`) contain SQL. Every other column is written with its library's own
calls, relations included; an op a library has no call for is written with the calls it has, and says so.

The fixture is that of `orm-domain.ts` — 1,000 users, 5,500 posts,
10,000 comments, plus the composite-key tenant graph (10 tenants, 1,000 tenant_users, 10,000 tenant_posts,
100,000 tenant_comments), 127,510 rows in all. It is re-applied before every op. The relation ops therefore
traverse 100 parents → 1,000 children → 10,000 grandchildren, the same window that bench measures.

**rows/op is measured, per cell, at that cell's own exec seam** — the total rows the op moved across the
DB→client boundary, summed over its statements. Every cell runs over the one shared fixture, so cells that
disagree on rows/op are doing different work; the fairness section reports that rather than averaging it
away. A cell with no row-observing seam reports a dash, never a zero.
Latency is p50 over the timed iterations; the row count comes from one un-timed probe per op, so the
published latencies do not pay for the observation.

Each language uses its own driver per dialect. TypeScript uses better-sqlite3 and pg, Go uses modernc.org/sqlite and pgx, and Rust uses rusqlite and tokio-postgres (postgres for the SDK). Absolute times across languages include the driver cost.

Reproduce: run `benchmark/crosslang/emit-setup.ts`, then `benchmark/crosslang/run-cells.sh <dialect>`, then
`benchmark/crosslang/results/aggregate.mjs`.

### sqlite — native_p50µs / sdk_p50µs (native÷sdk)

| op | rows/op | typescript | go | rust |
|----|--------:|----|----|----|
| findAll | 100 | —/42 (—) | 71/41 (1.73×) | 14/12 (1.17×) |
| filterPaginateSort | 20 | —/353 (—) | 938/936 (1.00×) | 350/339 (1.03×) |
| findFirst | 1 | —/6 (—) | 10/9 (1.11×) | 4/3 (1.33×) |
| findUnique | 1 | —/2 (—) | 6/4 (1.50×) | 0/0 (—) |
| nestedFindAll | 1,100 | —/440 (—) | 1203/581 (2.07×) | 248/188 (1.32×) |
| nestedFindFirst | 11 | —/16 (—) | 41/28 (1.45×) | 9/7 (1.29×) |
| nestedFindUnique | 11 | —/11 (—) | 35/26 (1.35×) | 5/4 (1.25×) |
| nestedRelations | 11,100 | —/4404 (—) | 14978/6063 (2.47×) | 2619/2046 (1.28×) |
| compositeRelations | 11,100 | —/6311 (—) | 19079/7787 (2.45×) | 3538/2755 (1.28×) |
| create | 0 | —/4 (—) | 11/10 (1.10×) | 2/1 (2.00×) |
| update | 0 | —/1 (—) | 4/3 (1.33×) | 0/0 (—) |
| upsert | 1 | —/4 (—) | 20/17 (1.15×) | 3/2 (1.50×) |
| createMany | 0 | —/20 (—) | 49/42 (1.17×) | 12/12 (1.00×) |
| upsertMany | 0 | —/20 (—) | 48/43 (1.12×) | 13/13 (1.00×) |
| updateMany | 0 | —/27 (—) | 75/61 (1.23×) | 23/21 (1.10×) |
| nestedCreate | 1 | —/9 (—) | 30/26 (1.15×) | 5/4 (1.25×) |
| nestedUpsert | 1 | —/8 (—) | 32/28 (1.14×) | 5/5 (1.00×) |
| nestedUpdate | 1 | —/9 (—) | 22/19 (1.16×) | 5/4 (1.25×) |
| delete | 1 | —/7 (—) | 27/25 (1.08×) | 4/3 (1.33×) |

### postgres — native_p50µs / sdk_p50µs (native÷sdk)

| op | rows/op | typescript | go | rust |
|----|--------:|----|----|----|
| findAll | 100 | 170/136 (1.25×) | 166/139 (1.20×) | 139/130 (1.07×) |
| filterPaginateSort | 20 | 299/268 (1.11×) | 468/473 (0.99×) | 290/288 (1.01×) |
| findFirst | 1 | 96/83 (1.16×) | 126/115 (1.10×) | 110/122 (0.91×) |
| findUnique | 1 | 89/70 (1.27×) | 115/106 (1.08×) | 108/104 (1.04×) |
| nestedFindAll | 1,100 | 955/556 (1.72×) | 1203/516 (2.33×) | 646/498 (1.30×) |
| nestedFindFirst | 11 | 185/148 (1.25×) | 246/249 (0.99×) | 223/219 (1.02×) |
| nestedFindUnique | 11 | 175/128 (1.37×) | 232/224 (1.04×) | 215/225 (0.95×) |
| nestedRelations | 11,100 | 8921/4354 (2.05×) | 11814/3384 (3.49×) | 4548/3210 (1.42×) |
| compositeRelations | 11,100 | 12267/6911 (1.77×) | 14727/4420 (3.33×) | 7079/5031 (1.41×) |
| create | 0 | 93/76 (1.22×) | 110/110 (1.00×) | 102/109 (0.94×) |
| update | 0 | 96/61 (1.57×) | 112/110 (1.02×) | 106/104 (1.02×) |
| upsert | 1 | 96/74 (1.30×) | 128/114 (1.12×) | 110/107 (1.03×) |
| createMany | 0 | 129/97 (1.33×) | 148/148 (1.00×) | 133/130 (1.02×) |
| upsertMany | 0 | 134/94 (1.43×) | 150/155 (0.97×) | 137/131 (1.05×) |
| updateMany | 0 | 120/79 (1.52×) | 143/136 (1.05×) | 127/128 (1.00×) |
| nestedCreate | 1 | 271/214 (1.26×) | 435/866 (0.50×) | 419/403 (1.04×) |
| nestedUpsert | 1 | 241/216 (1.11×) | 436/664 (0.66×) | 473/402 (1.18×) |
| nestedUpdate | 1 | 264/204 (1.29×) | 447/878 (0.51×) | 436/406 (1.07×) |
| delete | 1 | 235/189 (1.24×) | 434/856 (0.51×) | 423/409 (1.03×) |

### sqlite — per-row cost, native / sdk (ns per row)

> Only ops that move rows. A write that returns nothing has no per-row cost and reads `—`;
> its cost is entirely the fixed per-call overhead of the latency table.

| op | rows/op | go | rust |
|----|--------:|----|----|
| findAll | 100 | 710/410 | 140/120 |
| filterPaginateSort | 20 | 46,900/46,800 | 17,500/16,950 |
| findFirst | 1 | 10,000/9,000 | 4,000/3,000 |
| findUnique | 1 | 6,000/4,000 | 0/0 |
| nestedFindAll | 1,100 | 1,093/528 | 225/171 |
| nestedFindFirst | 11 | 3,682/2,545 | 818/636 |
| nestedFindUnique | 11 | 3,182/2,364 | 455/364 |
| nestedRelations | 11,100 | 1,349/546 | 236/184 |
| compositeRelations | 11,100 | 1,719/701 | 319/248 |
| upsert | 1 | 19,500/17,000 | 3,000/2,000 |
| nestedCreate | 1 | 30,000/26,000 | 5,000/4,000 |
| nestedUpsert | 1 | 32,000/28,000 | 5,000/5,000 |
| nestedUpdate | 1 | 22,000/19,000 | 5,000/4,000 |
| delete | 1 | 27,000/25,000 | 4,000/3,000 |

### postgres — per-row cost, native / sdk (ns per row)

> Only ops that move rows. A write that returns nothing has no per-row cost and reads `—`;
> its cost is entirely the fixed per-call overhead of the latency table.

| op | rows/op | typescript | go | rust |
|----|--------:|----|----|----|
| findAll | 100 | 1,700/1,355 | 1,660/1,385 | 1,385/1,300 |
| filterPaginateSort | 20 | 14,925/13,400 | 23,400/23,650 | 14,475/14,400 |
| findFirst | 1 | 96,000/82,500 | 126,000/115,000 | 110,000/121,500 |
| findUnique | 1 | 89,000/70,000 | 114,500/106,000 | 108,000/103,500 |
| nestedFindAll | 1,100 | 868/505 | 1,094/469 | 587/452 |
| nestedFindFirst | 11 | 16,818/13,409 | 22,364/22,591 | 20,273/19,909 |
| nestedFindUnique | 11 | 15,909/11,636 | 21,091/20,364 | 19,500/20,455 |
| nestedRelations | 11,100 | 804/392 | 1,064/305 | 410/289 |
| compositeRelations | 11,100 | 1,105/623 | 1,327/398 | 638/453 |
| upsert | 1 | 95,500/73,500 | 127,500/114,000 | 110,000/107,000 |
| nestedCreate | 1 | 270,500/214,000 | 435,000/866,000 | 419,000/402,500 |
| nestedUpsert | 1 | 240,500/216,000 | 435,500/663,500 | 473,000/401,500 |
| nestedUpdate | 1 | 263,500/204,000 | 447,000/878,000 | 436,000/406,000 |
| delete | 1 | 234,500/189,000 | 433,500/855,500 | 422,500/409,000 |

### fixed overhead vs per-row cost

Not separable from ONE scale (1). Re-emit the fixture at another scale and
re-run the cells into `results/scale-<factor>/` (`emit-setup.ts 0.1`, then the cells).

### fairness — rows/op agreement across cells

Every cell that can observe rows reports the SAME rows/op for every op × dialect.

### coverage (rows collected)

typescript.native.sqlite @scale 1        SKIP (no data)
typescript.sdk.sqlite @scale 1           samples=1140
typescript.native.postgres @scale 1      samples=1140
typescript.sdk.postgres @scale 1         samples=1140
go.native.sqlite @scale 1                samples=1140
go.sdk.sqlite @scale 1                   samples=1140
go.native.postgres @scale 1              samples=1140
go.sdk.postgres @scale 1                 samples=1140
rust.native.sqlite @scale 1              samples=1140
rust.sdk.sqlite @scale 1                 samples=1140
rust.native.postgres @scale 1            samples=1140
rust.sdk.postgres @scale 1               samples=1140
