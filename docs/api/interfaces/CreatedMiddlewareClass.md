[API](../README.md) / CreatedMiddlewareClass

# Interface: CreatedMiddlewareClass\<S\>

Defined in: [Middleware.ts:457](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L457)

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

Defined in: [Middleware.ts:467](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L467)

Constructor

## Methods

### getCurrentContext()

```ts
getCurrentContext(): S;
```

Defined in: [Middleware.ts:459](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L459)

Get the current request's state (creates new instance if none exists)

#### Returns

`S`

***

### run()

```ts
run<R>(fn: () => R): R;
```

Defined in: [Middleware.ts:461](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L461)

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

Defined in: [Middleware.ts:463](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L463)

Check if a context exists for the current request

#### Returns

`boolean`

***

### clearContext()

```ts
clearContext(): void;
```

Defined in: [Middleware.ts:465](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L465)

Clear the current context (useful for testing)

#### Returns

`void`

