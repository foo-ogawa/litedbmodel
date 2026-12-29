[API](../README.md) / sql

# Function: sql()

```ts
function sql<V, M>(strings: TemplateStringsArray, col: Column<V, M>): SqlTypedFragment<V, M>;
```

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

Writes a condition or a SQL fragment whose values are passed as parameters.

- Values beside the template: `[sql\`${Col} LIKE ?\`, value]`, `[sql\`${Col} BETWEEN ? AND ?\`, [low, high]]`,
  `[sql\`${Col} IN (?)\`, values]`.
- Values written in the template: `sql\`${Col} > ${value}\``. For a list, write the parentheses:
  `sql\`${Col} IN (${values})\``.
- No value: `sql\`${Col} IS NULL\``.
- `?` is always a placeholder, so PostgreSQL's `?`, `?|` and `?&` JSONB operators cannot be written:
  call `jsonb_exists`, `jsonb_exists_any` or `jsonb_exists_all` instead.
- To search for text that may contain `%` or `_`, pass `Model.makeLikeString(text)` to `LIKE`
  with the escape character as a value — `[sql\`${Col} LIKE ? ESCAPE ?\`, [pattern, '\\\\']]` — which works on
  all three databases.

## Type Parameters

| Type Parameter |
| ------ |
| `V` |
| `M` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `strings` | `TemplateStringsArray` |
| `col` | [`Column`](../interfaces/Column.md)`<V, M>` |

## Returns

[`SqlTypedFragment`](../interfaces/SqlTypedFragment.md)`<V, M>`

***

```ts
function sql<V, M>(strings: TemplateStringsArray, col: Column<V, M>, value: V): SqlCondition<M>;
```

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

Single Column + 1 value → SqlCondition (Pattern B: `sql\`${Col} > ${value}\``).

## Type Parameters

| Type Parameter |
| ------ |
| `V` |
| `M` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `strings` | `TemplateStringsArray` |
| `col` | [`Column`](../interfaces/Column.md)`<V, M>` |
| `value` | `V` |

## Returns

[`SqlCondition`](../interfaces/SqlCondition.md)`<M>`

***

```ts
function sql<V, M>(strings: TemplateStringsArray, col: Column<V, M>, v1: V, v2: V): SqlCondition<M>;
```

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

Single Column + 2 values → SqlCondition (Pattern B: BETWEEN).

## Type Parameters

| Type Parameter |
| ------ |
| `V` |
| `M` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `strings` | `TemplateStringsArray` |
| `col` | [`Column`](../interfaces/Column.md)`<V, M>` |
| `v1` | `V` |
| `v2` | `V` |

## Returns

[`SqlCondition`](../interfaces/SqlCondition.md)`<M>`

***

```ts
function sql<V, M>(strings: TemplateStringsArray, col: Column<V, M>, values: readonly V[]): SqlCondition<M>;
```

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

Single Column + array → SqlCondition (Pattern B: IN).

## Type Parameters

| Type Parameter |
| ------ |
| `V` |
| `M` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `strings` | `TemplateStringsArray` |
| `col` | [`Column`](../interfaces/Column.md)`<V, M>` |
| `values` | `readonly V[]` |

## Returns

[`SqlCondition`](../interfaces/SqlCondition.md)`<M>`

***

```ts
function sql(strings: TemplateStringsArray, ...values: (Column<any, any> | { TABLE_NAME: string } | SqlRaw | SqlRef | DBParentRef)[]): SqlFragment;
```

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

Multiple Columns / TABLE_NAME only → SqlFragment (for QUERY).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `strings` | `TemplateStringsArray` |
| `...values` | `(`[`Column`](../interfaces/Column.md)`<any, any> \| { TABLE_NAME: string } \|`[`SqlRaw`](../classes/SqlRaw.md)`\|`[`SqlRef`](../classes/SqlRef.md)`\|`[`DBParentRef`](../classes/DBParentRef.md)`)[]` |

## Returns

[`SqlFragment`](../interfaces/SqlFragment.md)

***

```ts
function sql(strings: TemplateStringsArray, ...values: SqlInterpolation[]): SqlFragment;
```

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

General: mixed interpolation → SqlFragment (for withQuery / execute).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `strings` | `TemplateStringsArray` |
| `...values` | [`SqlInterpolation`](../README.md#sqlinterpolation)`[]` |

## Returns

[`SqlFragment`](../interfaces/SqlFragment.md)


<!--@embedoc:api_examples name="sql"-->
## Examples

```ts
import { DBModel, Middleware, model, column, sql } from 'litedbmodel';

@model('team_members')
class MemberModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @column.bigint() age?: bigint;
  @column.text() status?: string;
  @column.text() deleted_at?: string;
}
const Member = MemberModel.asModel();

async function search(text: string, minAge: bigint, statuses: string[]) {
  const names = (members: MemberModel[]) => members.map((m) => m.name);

  return {
    // `?` placeholders in the template, values in the tuple
    between: names(await Member.find([[sql`${Member.age} BETWEEN ? AND ?`, [minAge, 65n]]])),
    // A list: write the parentheses yourself
    inList: names(await Member.find([sql`${Member.status} IN (${statuses})`])),
    inTuple: names(await Member.find([[sql`${Member.status} IN (?)`, statuses]])),
    // No value
    alive: names(await Member.find([sql`${Member.deleted_at} IS NULL`])),
    // Values written in the template become parameters
    older: names(await Member.find([sql`${Member.age} > ${minAge}`])),
    // LIKE on text that may contain % or _ (the escape character as a value works on all three databases)
    contains: names(await Member.find([[sql`${Member.name} LIKE ? ESCAPE ?`, [Member.makeLikeString(text), '\\']]])),
  };
}
```
<!--@embedoc:end-->
