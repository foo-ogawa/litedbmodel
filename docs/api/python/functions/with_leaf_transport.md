[API](../README.md) / with\_leaf\_transport

# Function: with\_leaf\_transport()

```python
def with_leaf_transport(driver_or_ctx: Union[Driver, ExecutionContext], dialect: str, fn: Callable[[], _T]) -> _T
```

Defined in: [leaves.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/leaves.py)

Run ``fn`` — calls of a bc ``python-native`` module's entries — with the leaf transport bound to
``driver_or_ctx`` (a driver, or an :class:`ExecutionContext` whose routing / middleware / named-DB
registry then resolve per statement) and ``dialect``. The prior binding is restored on exit, so scopes
nest. Bind per request with that request's context: the context is the request scope.

``fn`` is also the request's CONNECTION scope: per pool, the first statement takes one connection, every
later statement of ``fn`` (reads, writes, transactions) runs on it in turn, and it returns to the pool
when ``fn`` ends. Once ``fn`` has used a database's writer (a transaction, :func:`with_writer`, a write
or DDL), that database's later reads in ``fn`` stay on
the same writer connection until ``fn`` ends; the next scope starts on the reader. A
nested ``with_leaf_transport`` (and one inside ``with_middleware_scope``) joins the outer scope.
SQL outside any scope raises :class:`SqlOutsideScopeError`.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `driver_or_ctx` | `Union[`[`Driver`](../interfaces/Driver.md)`,`[`ExecutionContext`](../classes/ExecutionContext.md)`]` |
| `dialect` | `str` |
| `fn` | `Callable[[], _T]` |

## Returns

`_T`

