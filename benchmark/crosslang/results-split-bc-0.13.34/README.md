# 生成コードと runtime の費用（behavior-contracts 0.13.34、litedbmodel 2.3.11）

- `samples.csv`: 1 行が 1 組の 1 回あたりの値。`native` は生成コード + runtime、`hand` は同じ SQL を出す手書き、`raw` は Rust だけの rusqlite を直接使う手書き
- `summary.txt`: 10 組の中央値。`win` は生成コードが手書きより遅かった組の数
- 層 `runtime` は driver を stub に置き換えた値、`sqlite`・`postgres` はデータベースまで通した値
- 環境: Linux arm64 の仮想環境（16 CPU）、2026-12-23。ほかの処理の負荷があるため、比は同じ組の中で比べる
- 計測プログラム: `go/lm_bench/lm_orm_native/split_test.go`、`rust/orm_bench/src/bin/split.rs`、`benchmark/crosslang/ts-cell/split.ts`、`python/orm_bench/split.py`、`php/orm_bench/split.php`
