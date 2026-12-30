/** The names of the rows in the languages: two of the declaration that would be one there fail when the code is generated. */
import { fieldName, typeName } from 'behavior-contracts/names';
import { expect, it } from 'vitest';
import { rowFiles } from '../../src/scp/emit/row-types';

type Spec = Parameters<typeof rowFiles>[1];
type Language = Parameters<typeof rowFiles>[0];
const EMITTER = { go: 'go-typed-native', rust: 'rust-typed-native', python: 'python-native', php: 'php-native' } as const;
const write = (language: Language, ...rows: { readonly name: string; readonly columns: readonly string[]; readonly document?: string }[]): ReturnType<typeof rowFiles> =>
  rowFiles(language, {
    behavior: 'Repo', name: 'repo', dir: 'gen', within: 'repo',
    rows: rows.map(({ name, columns, document }) => ({
      model: class {},
      type: { name, obj: { ...Object.fromEntries(columns.map((c) => [c, 'string'])), ...(document === undefined ? {} : { doc: { name: document, obj: { at: 'string' } } }) } },
      // Rust writes a row of its own for one with relations alone
      relations: document === undefined ? [] : [{ name: 'posts', many: true, parentKeys: ['id'], childKeys: ['id'], forms: [undefined], keyType: 'string', read: 'postsOfUser', child: { name: 'Post', obj: { id: 'string' } } }],
    })),
  } as unknown as Spec, { type: (n) => typeName(EMITTER[language], n), field: (n) => fieldName(EMITTER[language], n) }, 'runtime');

// @verifies GEN-7
it.each([
  ['go', { name: 'User', columns: ['user_id', 'userId', 'UserId'] }, undefined],
  ['rust', { name: 'User', columns: ['self', 'self_'] }, "'self' and 'self_' of the row User are both 'self_' in the generated code: rename one"],
  ['python', { name: 'User', columns: ['class', 'class_', 'class__'] }, undefined],
  ['php', { name: 'User', columns: ['this', 'this_'] }, undefined],
] as const)('%s: the columns of a row', (language, row, failure) => {
  if (failure === undefined) expect(() => write(language, row)).not.toThrow();
  else expect(() => write(language, row)).toThrow(failure);
});

// @verifies GEN-7
it.each([
  ['rust', 'Option', 'p_Option'],
  ['php', 'List', 'BC_List'],
] as const)('%s: the models %s and %s', (language, one, other) => {
  expect(() => write(language, { name: one, columns: ['id'] }, { name: other, columns: ['id'] })).toThrow(`'${one}' and '${other}' of the rows of Repo are both '${other}' in the generated code: rename one`);
});

/** What a language calls a part of its own, where the type of a JSON column has the name of that. */
// @verifies GEN-7
it.each([
  ['rust', 'RowGroup', 'RowGroup as _RowGroup'],
  ['rust', 'PartialEq', '::std::cmp::PartialEq'],
  ['python', 'RowGroup', 'RowGroup as _RowGroup'],
  ['php', 'RowGroup', 'RowGroup as _RowGroup'],
] as const)('%s: a JSON column of the type %s', (language, name, part) => {
  const { files } = write(language, { name: 'User', columns: ['id'], document: name });
  expect([...files.values()].join('\n')).toContain(part);
});
