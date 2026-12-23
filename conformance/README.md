# litedbmodel SCP conformance harness

The conformance corpus for the litedbmodel v2 SCP surface: the machine-verified half of the §10
promise — **同一宣言 + 入力 → 同一 SQL + 同一結果** — across dialects and languages.

## The pipeline every vector goes through

```
decorated models + DECLARED endpoints (harness.ts fixtures — no SQL anywhere)
  → emitBehaviorModule                    the library's lowering (src/scp/emit)
  → tsc --strict over the emitted source  bc's authoring requirement
  → bc generate --lang typescript-typed   the real CLI; no litedbmodel code in the path
  → bind(new SqlRuntime(ctx))             the ONLY hand-wiring: calling the generated method
  → SQLite (in-memory) / live PostgreSQL / live MySQL
```

The corpus is therefore a contract on the ARTIFACT the language runtimes run, not on a TS-only
build. There is one generator and one runner; both drive that pipeline.

## Layout

```
conformance/
  harness.ts            SSoT: the fixtures, the pipeline, the vector types, the asserter
  gen-vectors.ts        writeCorpus()/checkCorpus() — capture the corpus from the pipeline
  gen-vectors.test.ts   vitest wrapper that (re)writes conformance/vectors/*.json
  vitest.config.ts      config for the generator (kept out of the main test/** include)
  vectors/*.json        the FROZEN corpus (one file per suite) — pure JSON
  .generated/           the emitted + bc-generated modules (gitignored, rebuilt on demand)
```

The **assertion baseline** lives in the main test suite: `test/scp/conformance-vectors.test.ts`
loads the frozen corpus, asserts it is byte-true to what the current pipeline produces (drift
gate), replays every vector, re-asserts dialect invariance from the frozen data, and checks the
relation CONTENT contracts. It is part of `vitest run`.

## The suites

| suite     | what one vector pins                                                                      |
|-----------|-------------------------------------------------------------------------------------------|
| `exec`    | one endpoint call on one dialect: the ordered `{sql, params}` the runtime handed the driver, the FULL materialized result (nested relation children included), and — for a write — the resulting DB state |
| `guard`   | a read whose baked runaway cap is exceeded, and the `LimitExceededError` it raises: `findHardLimit` bakes `LIMIT cap + 1` and the READ BOUNDARY throws; `hasManyHardLimit` (or a per-relation override) rides on the relation child fetch and the RUNTIME throws — the raw child rows exist nowhere else, so the vector's statements stop at the fetch that overran |
| `dialect` | the `orderByNulls` dialect primitive                                                      |

The SQL golden and the result golden come from the SAME execution, so a rendered statement in the
corpus is always one a real database answered — never a rendering that could not occur.

## Dialect invariance is enforced at capture

Every exec case is generated for all three dialects from the SAME declaration and input.
`generateCorpus()` FAILS LOUDLY if a read's result differs between dialects, or if a write's
`changes` count or resulting DB state differs. The frozen corpus is re-checked for the same
property by the assertion test, so the invariant is readable from the data.

## Content, never counts

A relation-bearing vector carries a `relationFields` contract — `relation path → the exact field
names every child at that path must carry` — and `checkRelationContent` asserts:

1. the path materialized at least one child object;
2. every child's field set is EXACTLY the declared one;
3. every declared field is non-null in at least one child.

A row-count assertion satisfies none of these. This is the direct answer to the defect where
typed-native relation ops returned children as empty structs and every count-only test passed it;
the assertion test carries negative controls that rebuild that symptom out of the frozen value and
prove the checker rejects it.

## Running

```bash
# assertion baseline (part of the normal suite; needs the docker PG + MySQL stack)
npx vitest run test/scp/conformance-vectors.test.ts

# regenerate the corpus after a reviewed change to the declarations / emitter / makesql
npx vitest run --config conformance/vitest.config.ts
```

The live databases come from `docker-compose.test.yml` (`npm run docker:up`); host ports are read
from `TEST_DB_*` / `TEST_MYSQL_*`, defaulting to PostgreSQL 5433 and MySQL 3307.

## Cross-language legs

`npm run conformance:livedb` (`livedb-run.ts`) is the cross-language gate: it replays the
`vectors-livedb/` corpus through each language's live-DB runner against real PostgreSQL and MySQL.
`gen-livedb.ts` generates that corpus from the same `harness.ts` declarations.

All four languages run; the summary always names how many of the four did, so a partial run can never
read as a full one.

### Adding an endpoint means hand-following two runners

Python and PHP dispatch `ops[vector['entry']]` — a name lookup on the generated module's facade — so
they need no edit. Go and Rust cannot look a method up by name, so each holds an endpoint TABLE keyed by
entry (`dispatch` / `DISPATCH`), whose bodies are signature-direct calls on the dialect's generated
module (the form CLAUDE.md §3.1 sanctions), and Rust additionally lowers each outType for comparison
through `impl_to_compare!`. A new endpoint needs both followed by hand, and **neither omission is a
build failure**:

| omission | what sees it |
| --- | --- |
| an entry with no arm in the table | the runner itself. Each asserts, from its own table with the corpus parsed and before any connection, that every entry the corpus uses is covered — `npm run conformance:dispatch:check`, or one half at a time with `go:dispatch:check` / `rust:dispatch:check` |
| a missing `impl_to_compare!` | `cargo clippy -p livedb_runner --features livedb --all-targets` — the runner is no default-member and its generated modules are behind that feature, so plain `cargo check` and `clippy --workspace` compile neither |

Both need no database. The coverage half is asserted from the table the runner really dispatches
through, so it cannot be fooled by how the source reads — a static scanner used to do this job and was
defeated twice by comment and string syntax it did not model (#201, #222).

What still only the live run can tell you is whether a present arm calls the right generated entry with
the right arguments — `npm run conformance:livedb` compares every vector's statements, full nested
result and resulting DB state against the frozen corpus, so a wrong call fails there.

## 5 言語 × 3 つの DB の表（`matrix/`）

`npm run conformance:livedb` は、最後に `matrix/run.ts` を呼ぶ。同じ宣言・同じ手順・同じ期待値を、5 言語が
SQLite・PostgreSQL・MySQL の実際の DB で流し、6 項目（読み書き・値・失敗・トランザクション・pool と復帰・
middleware と振り分け）の表を `.generated-livedb/matrix/table.md` に書く。表には、流した driver と DB の版が入る。

| ファイル | 役割 |
|---|---|
| `model.ts` | 手順と期待値の書き方 |
| `declare.ts`・`values.ts` | モデル・入口・DDL と、型ごとの境界の値（値の表の正本は `ssot/instances/value-type.yaml` で、`values.ts` は読むだけ） |
| `cases.ts`・`vectors.ts` | 手順と期待値（`vectors.ts` は、`vectors/exec.json` を SQLite でも 5 言語で流す） |
| `route-cases.ts`・`routes.ts` | 文の行き先（読み書きの振り分け・名前付きの DB・手で書いた `@behavior`）、middleware、利用者が開いた接続 |
| `coverage.ts` | 項目ごとの細目と、対象外にする理由 |
| `build.ts` | 5 言語の生成コードと、手順の書き出し |
| `exec/` | 言語ごとの実行役。手順を流して、起きた事を書き出すだけ（期待値を持たない） |
| `report.ts` | 期待値との照らし合わせと、表 |

- 失敗か未実行が 1 つでもあれば、`conformance:livedb` は失敗する。飛ばす指定は無い。その driver に無い機能は、理由を書いて対象外にする。
- 失敗すると分かっている使い方は、値の表の `known` に言語ごとの理由を書く。流して失敗を確かめ、表に「既知の失敗」として載せる。成功したら、`known` を外すまで `conformance:livedb` は失敗する。
- `npx tsx conformance/matrix/run.ts --require-complete` は、試験の無い欄があっても失敗にする（公開の前の確認）。
- 言語ごとに期待値を分けるのは、MySQL の FLOAT の 6 桁を超える値だけ。
