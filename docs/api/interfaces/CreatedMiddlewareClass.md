[API](../README.md) / CreatedMiddlewareClass

# Interface: CreatedMiddlewareClass\<S\>

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Type for the middleware class created by createMiddleware.
Provides typed access to state via getCurrentContext().

## Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `S extends object` | The state object type |

## Constructors

### constructor

```ts
new CreatedMiddlewareClass(): CreatedMiddlewareClass;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Constructor

## Methods

### getCurrentContext()

```ts
getCurrentContext(): S;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Get the current request's state (creates new instance if none exists)

#### Returns

`S`

***

### run()

```ts
run<R>(fn: () => R): R;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Run a function with a fresh middleware context

#### Type Parameters

| Type Parameter |
| ------ |
| `R` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fn` | `() => R` |

#### Returns

`R`

***

### hasContext()

```ts
hasContext(): boolean;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Check if a context exists for the current request

#### Returns

`boolean`

***

### clearContext()

```ts
clearContext(): void;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Clear the current context (useful for testing)

#### Returns

`void`


<!--@embedoc:api_examples name="CreatedMiddlewareClass"-->
<!-- no example -->
<!--@embedoc:end-->
