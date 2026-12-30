[API](../README.md) / build\_routing\_config

# Function: build\_routing\_config()

```python
def build_routing_config(setups: Sequence[ConnectionSetup]) -> Tuple[RoutingConfig, PoolCloser]
```

Defined in: [connection_routing.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/connection_routing.py)

The C3 ``set_config`` result: the :class:`RoutingConfig` an :class:`ExecutionContext` runs on,
plus a ``close()`` that shuts every constructed pool (:func:`close_all_pools`). Build it from one or
more :class:`ConnectionSetup` s (the one named ``default``, or the first unnamed, is the default
connection). Mirrors the TS ``buildRoutingConfig``.

For each setup: resolve the config, CALL its :data:`PoolFactory` to construct the pool(s) — so
``min_pool`` / ``max_pool`` / ``keep_alive`` / ``keep_alive_initial_delay_millis`` are applied at
— each pool then carries the session values (query_timeout/search_path/charset) it was connected with.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `setups` | `Sequence[`[`ConnectionSetup`](../classes/ConnectionSetup.md)`]` |

## Returns

`Tuple[`[`RoutingConfig`](../classes/RoutingConfig.md)`, PoolCloser]`

