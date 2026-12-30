[API](../README.md) / model

# Function: model()

```ts
function model<T extends { new (...args: unknown[]): object }>(constructor: T): T;
```

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

## Type Parameters

| Type Parameter |
| ------ |
| `T extends { new (...args: unknown[]): object }` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `constructor` | `T` |

## Returns

`T`

***

```ts
function model(tableName: string): ModelClassDecorator;
```

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `tableName` | `string` |

## Returns

[`ModelClassDecorator`](../interfaces/ModelClassDecorator.md)

***

```ts
function model(tableName: string, options: ModelOptions): ModelClassDecorator;
```

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `tableName` | `string` |
| `options` | [`ModelOptions`](../interfaces/ModelOptions.md) |

## Returns

[`ModelClassDecorator`](../interfaces/ModelClassDecorator.md)


<!--@embedoc:api_examples name="model"-->
## Examples

```ts
// Declare a date-only column with date(), which takes the text of a day, and a point in time with datetime(); both read back as strings
@model('example_events')
class EventModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() created_at?: string;
  @column.date() held_on?: string;
}
const Event = EventModel.asModel();

async function save(createdAt: Date, heldOn: Date) {
  await DBModel.transaction(() => Event.create([[Event.id, 1n], [Event.created_at, createdAt], [Event.held_on, formatLocalDate(heldOn)]]));
  const [event] = await Event.find([[Event.id, 1n]]);
  return event!;
}
```

```ts
// new Date() takes the string as it is, also the PostgreSQL form '2024-06-15 10:30:00+00' (a space, no T)
const parsed = new Date(event.created_at!);
```

```ts
// Do not turn the space into a T: with a T, the offset has to be written +00:00
const broken = new Date('2024-06-15T10:30:00+00'); // Invalid Date
```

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
