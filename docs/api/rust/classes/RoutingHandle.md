[API](../README.md) / RoutingHandle

# Struct: RoutingHandle

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

A handle owning the constructed [`RoutingConfig`] + all its pools, with an explicit
[`RoutingHandle::close`] that drops every pool (closing each driver's internal connection pool). The
rust analogue of the TS `{ routing, close }`. Because a live driver's pool closes on `Drop`, `close`
simply drops the routing (and thus all `Arc`s). Deref to the [`RoutingConfig`] for building a ctx.

## Methods

### routing()

```rust
pub fn routing(&self) -> &RoutingConfig
```

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

The [`RoutingConfig`] to build a routed ctx from
([`for_routing`](crate::seam::for_routing)).

#### Returns

`&`[`RoutingConfig`](../classes/RoutingConfig.md)

***

### close()

```rust
pub fn close(self)
```

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

Close every constructed pool (drops all driver `Arc`s ⇒ each internal pool closes). Consumes the
handle. Mirrors the TS `closeAllPools`. After close, a ctx built from this routing must not be
used (its drivers are gone).

