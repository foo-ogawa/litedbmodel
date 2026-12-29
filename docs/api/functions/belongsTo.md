[API](../README.md) / belongsTo

# Function: belongsTo()

```ts
function belongsTo<Value = unknown>(keys: KeysFactory, options?: RelationDecoratorOptions): RelationDecorator<Value>;
```

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

BelongsTo relation decorator (N:1).
Defines a many-to-one relationship where this model belongs to a parent record.
The key column rules of `hasMany` apply.

## Type Parameters

| Type Parameter |
| ------ |
| `Value = unknown` |

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `keys` | [`KeysFactory`](../README.md#keysfactory) | Factory function returning [sourceKey, targetKey] or composite key pairs |
| `options?` | [`RelationDecoratorOptions`](../interfaces/RelationDecoratorOptions.md) | Optional order and where clauses |

## Returns

[`RelationDecorator`](../interfaces/RelationDecorator.md)`<Value>`


<!--@embedoc:api_examples name="belongsTo"-->
## Examples

```ts
import { DBModel, model, column, hasMany, belongsTo, hasOne } from 'litedbmodel';

@model('authors', { order: () => Author.id.asc() })
class AuthorModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;

  @hasMany(() => [Author.id, Book.author_id], { order: () => Book.id.asc() })
  declare books: Promise<BookModel[]>;

  @hasOne(() => [Author.id, Profile.author_id])
  declare profile: Promise<ProfileModel | null>;
}
const Author = AuthorModel.asModel();

// `filter` applies to every read of the model, relation loads included
@model('books', { filter: () => [[Book.deleted, false]] })
class BookModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
  @column.boolean() deleted?: boolean;

  @belongsTo(() => [Book.author_id, Author.id])
  declare author: Promise<AuthorModel | null>;
}
const Book = BookModel.asModel();

@model('profiles')
class ProfileModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() bio?: string;
}
const Profile = ProfileModel.asModel();

async function load() {
  const authors = await Author.find([]);
  // A relation is loaded for every author of the result in one query
  const books = await authors[0].books;
  const profile = await authors[0].profile;
  const author = await books[0].author;
  return { titles: books.map((b) => b.title), bio: profile?.bio, author: author?.name };
}
```
<!--@embedoc:end-->
