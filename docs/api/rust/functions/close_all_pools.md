[API](../README.md) / close\_all\_pools

# Function: close\_all\_pools()

```rust
pub fn close_all_pools()
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

Close the pools of every database of [`DBModel::set_config`] and [`DBModel::create_db_base`] and forget the
configuration: a statement after it fails with "no database configured" until `set_config` configures again.
A call that is running, and a request scope that holds a connection, keep that connection until they end. The
logger stays. The pools of a `build_routing_config` are closed by their own handle.

