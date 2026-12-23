[API](../README.md) / TransactionRolledBackError

# Class: TransactionRolledBackError

Defined in: [types.ts:488](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L488)

Error thrown when the database undid a transaction whose function caught the failure of a statement and went on.
Nothing the function wrote was saved. The failure is its `cause`; when that one can be retried, so can the transaction.

## Extends

- `Error`

## Constructors

### constructor

```ts
new TransactionRolledBackError(cause: unknown, savepoint?: boolean): TransactionRolledBackError;
```

Defined in: [types.ts:490](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L490)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `cause` | `unknown` |  |
| `savepoint?` | `boolean` | a savepoint would have kept the transaction (PostgreSQL) **Default** `false` |

