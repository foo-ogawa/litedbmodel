// The `#region <symbol>` blocks are shown on the API page of that symbol (`npm run docs:check`).
import { expect, it } from 'vitest';
// #region model hasMany belongsTo hasOne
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
// #endregion

DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });

// @verifies REL-2-01, REL-3-01
it('API examples: relations', async () => {
  await DBModel.execute('CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT)');
  await DBModel.execute('CREATE TABLE books (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, deleted INTEGER)');
  await DBModel.execute('CREATE TABLE profiles (id INTEGER PRIMARY KEY, author_id INTEGER, bio TEXT)');
  await DBModel.execute("INSERT INTO authors VALUES (1, 'ann')");
  await DBModel.execute("INSERT INTO books VALUES (1, 1, 'first', 0), (2, 1, 'gone', 1)");
  await DBModel.execute("INSERT INTO profiles VALUES (1, 1, 'writer')");
  expect(await load()).toEqual({ titles: ['first'], bio: 'writer', author: 'ann' });
});
