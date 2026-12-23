export GOFLAGS=-buildvcs=false
go test -c -tags bench_sqlite -o /tmp/lm.test ./lm_bench/lm_orm_native/
cd lm_bench/lm_orm_native
[ "$1" = prof ] || { for L in runtime sqlite; do SPLIT_LAYER=$L /tmp/lm.test -test.run TestSplitMeasure -test.timeout 30m; done; exit; }
for c in findAll findUnique nestedRelations compositeRelations create createMany; do
  echo "##### $c"
  /tmp/lm.test -test.run x -test.bench "SplitNative/$c\$" -test.benchtime 4s -test.cpuprofile /tmp/c.prof | grep ns/op
  go tool pprof -top -cum -nodecount 400 -nodefraction=0 /tmp/lm.test /tmp/c.prof 2>/dev/null | grep -E 'Total samples|litedbmodel|gcBgMarkWorker|mallocgc$|bgsweep|database/sql|FormatInt|ParseInt|concat|behavior-contracts' | head -48
  echo "--- alloc"
  /tmp/lm.test -test.run x -test.bench "SplitNative/$c\$" -test.benchtime 200x -test.memprofile /tmp/m.prof -test.memprofilerate 1 | grep ns/op
  go tool pprof -sample_index=alloc_space -lines -top -nodecount 22 /tmp/lm.test /tmp/m.prof 2>/dev/null | tail -n +5
done
