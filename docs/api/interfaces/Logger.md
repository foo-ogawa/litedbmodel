[API](../README.md) / Logger

# Interface: Logger

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

Receives the library's log messages; pass one as `DBConfigOptions.logger`.

## Methods

### debug()

```ts
debug(message: string, ...args: unknown[]): void;
```

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `string` |
| `...args` | `unknown[]` |

#### Returns

`void`

***

### info()

```ts
info(message: string, ...args: unknown[]): void;
```

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `string` |
| `...args` | `unknown[]` |

#### Returns

`void`

***

### warn()

```ts
warn(message: string, ...args: unknown[]): void;
```

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `string` |
| `...args` | `unknown[]` |

#### Returns

`void`

***

### error()

```ts
error(message: string, ...args: unknown[]): void;
```

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `string` |
| `...args` | `unknown[]` |

#### Returns

`void`


<!--@embedoc:api_examples name="Logger"-->
<!-- no example -->
<!--@embedoc:end-->
