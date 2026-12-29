[API](../README.md) / MiddlewareHandle

# Struct: MiddlewareHandle

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

MiddlewareHandle is the registration handle [NewMiddleware] returns: its [MiddlewareHandle.Descriptor]
registers it, and [MiddlewareHandle.State] reads the CURRENT execution scope's state instance (a
fresh per-scope value, the v1 getCurrentContext). One handle → one state token.

## Methods

### Descriptor()

```go
func (h *MiddlewareHandle) Descriptor() *MiddlewareDescriptor
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

Descriptor returns the underlying [MiddlewareDescriptor] to register (via [RegisterMiddleware]).

#### Returns

`*`[`MiddlewareDescriptor`](../classes/MiddlewareDescriptor.md)

***

### ResetState()

```go
func (h *MiddlewareHandle) ResetState(goCtx context.Context)
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

ResetState resets this handle's state in the current scope to a fresh instance (testing convenience).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `goCtx` | `context.Context` |

***

### State()

```go
func (h *MiddlewareHandle) State(goCtx context.Context) any
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

State reads the CURRENT execution scope's state instance for this handle (the go context resolves
the scope registry; a fresh instance is lazily built per scope via the config's NewState). Returns
nil for a handle with no NewState. This is the v1 getCurrentContext — concurrent scopes each read
their OWN state.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `goCtx` | `context.Context` |

#### Returns

`any`

