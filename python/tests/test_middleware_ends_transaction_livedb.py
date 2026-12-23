"""A middleware answers a statement that ends the transaction, and does not pass it on."""
import os
import pytest
from litedbmodel_runtime import ExecutionContext, MiddlewareChain, RunInfo, context_for_driver, rt, transaction, with_leaf_transport
from test_rt_livedb import _Db, every_db
T = f"scp_mw_{os.getpid()}"

@pytest.fixture
def db(request):
    d = _Db(request.param)
    d.ddl(f"DROP TABLE IF EXISTS {T}", f"CREATE TABLE {T} (id INTEGER PRIMARY KEY)")
    yield d
    d.ddl(f"DROP TABLE IF EXISTS {T}")
    d.driver.close()

@every_db
@pytest.mark.parametrize("held", ["COMMIT", "ROLLBACK"])
def test_the_transaction_does_not_outlive_transaction(db, held):
    seen = []
    def keep(sql, params, next_):
        seen.append(sql)
        return RunInfo(0, 0) if sql == held else next_(sql, params)
    ctx = ExecutionContext(db.driver, MiddlewareChain([keep]))
    insert = lambda id: rt.execute(f"INSERT INTO {T} (id) VALUES (?)", (id,))
    def body():
        insert(1)
        if held == "ROLLBACK":
            raise KeyError("body")
        return "value"
    run = lambda: with_leaf_transport(ctx, db.name, lambda: transaction(ctx, body, None, db.name))
    if held == "COMMIT":
        assert run() == "value"
    else:
        with pytest.raises(KeyError):
            run()
    assert seen[-1] == held
    db.written(lambda: insert(2))  # on the connection the first one had
    other = db if db.name == "sqlite" else _Db(db.name)
    assert [r[0] for r in other.bound(lambda: rt.query(f"SELECT id FROM {T}", (), ("id",)))] == [2]
    if other is not db:
        other.driver.close()
