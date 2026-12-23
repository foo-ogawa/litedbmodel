[API](../README.md) / closeAllPools

# Function: closeAllPools()

```ts
function closeAllPools(): Promise<void>;
```

Defined in: [DBHandler.ts:336](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBHandler.ts#L336)

Close all connection pools. A handler opens its database again when it is next used.

## Returns

`Promise<void>`

