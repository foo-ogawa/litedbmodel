[API](../README.md) / context\_for\_driver

# Function: context\_for\_driver()

```python
def context_for_driver(driver: Driver) -> ExecutionContext
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

**Backward-compat wrapper (§6) + Phase D middleware hook (#95).** Wrap a raw :class:`Driver` in
a thin :class:`ExecutionContext`: reader = writer = the same driver, a single DB, no pinned tx
connection. Its middleware chain resolves the ambient/scope-local ``middleware`` registry
(:func:`litedbmodel_runtime.middleware.active_sql_middlewares`) at wrap time (Phase D), so a
middleware registered via ``register_middleware(...)`` / ``use(...)`` intercepts the SQL — and, when
NO middleware is registered, the chain is empty and the seam is a pure passthrough to
``driver.prepare(...).all()/run()``, i.e. **byte-identical** (the conformance/livedb runners register
none, so they are unchanged). This is the Python analogue of the TS ``contextForDriver`` / rust
``for_driver`` / go ``ContextForDB`` (§6).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `driver` | [`Driver`](../interfaces/Driver.md) |

## Returns

[`ExecutionContext`](../classes/ExecutionContext.md)

