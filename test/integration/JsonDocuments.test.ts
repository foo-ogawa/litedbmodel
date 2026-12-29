/**
 * A JSON document of the caller is written by a generated method as `DBModel` writes it: a field it does not have is not in the
 * row, one it has as null is null there, and a boolean, a time and an integer of any size are those of JSON.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { boundAndDirect, DIALECTS } from '../helpers/bound';
import { DocumentReads, DocumentsRepo, Papers, type Paper } from './authored/documents-repo';

const LEAST: Paper = { title: 'a' };
const NULLS: Paper = { title: 'b', mark: null, size: null, place: { city: 'x', floor: null }, notes: [{ text: 'n', by: null }, { text: 'm' }] };
const FULL: Paper = { title: 'it\'s "c"', phone: '1', mark: 'm', open: true, size: 7n, at: new Date('2024-01-01T20:00:00.000Z'), place: { city: 'y', zip: '9', floor: 2n }, notes: [] };
/** Fields its type does not have, at every depth: `DBModel` writes them. */
const MORE = { title: 'd', extra: 'kept', _given: 'own', place: { city: 'z', more: 1, _given: { city: 'other' } }, notes: [{ text: 'n', other: true }] } as unknown as Paper;
const ALL = [LEAST, NULLS, FULL, MORE];
/** A value of every kind that JSON has. */
const KINDS = {
  title: '水 "a\\b" \'c\'\n🌱', part: { name: '', notes: {}, sizes: [0.1, -2.5] }, notes: [], none: {}, half: 1234.5678, serial: '9007199254740993', open: true, shut: false, mark: null,
} as unknown as Paper;

const parsed = (v: unknown): unknown => (typeof v === 'string' ? JSON.parse(v) : v);

// `DBModel` writes a document with `JSON.stringify`, which has no form for a bigint.
const plain = BigInt.prototype as unknown as { toJSON?: () => number };

// @verifies GEN-12-3, GEN-12-4
describe.each(DIALECTS)('a JSON document on %s', (dialect) => {
  plain.toJSON = function (this: bigint) { return Number(this); };
  const json = dialect === 'sqlite' ? 'TEXT' : dialect === 'postgres' ? 'JSONB' : 'JSON';
  const { methods, own, seed } = boundAndDirect({
    source: 'test/integration/authored/documents-repo.ts',
    behavior: 'DocumentsRepo',
    target: DocumentsRepo,
    tables: ['jd_items'],
    schema: () => ['DROP TABLE IF EXISTS jd_items', `CREATE TABLE jd_items (id BIGINT PRIMARY KEY, name TEXT, doc ${json}, docs ${json}, word ${json})`, `INSERT INTO jd_items (id, doc) VALUES (1, '{"title":"old","unknown":{"deep":[1]}}')`],
    row: (row) => ({ ...row, doc: parsed(row.doc), docs: parsed(row.docs) }),
    calls: {
      create: ALL.map((d) => [2n, d]),
      createText: [[2n, '{"c":1}']],
      createTexts: [[[{ id: 2n, doc: '{"c":1}' }, { id: 3n, doc: '[1,"a"]' }]]],
      updateText: [[1n, '{"c":1}']],
      castText: [[1n, '{"c":1}']],
      createIf: [[2n, NULLS], [2n], [2n, MORE]],
      upsert: ALL.map((d) => [1n, d]),
      update: [[1n, NULLS, ALL], [1n, null, []]],
      createMany: [[ALL.map((doc, i) => ({ id: BigInt(i + 2), doc, docs: [doc, LEAST] }))]],
      updateMany: [[[{ id: 1n, doc: NULLS }]], [[{ id: 1n }]], [[{ id: 1n, doc: MORE, extra: 'not a column' }]]],
      updateManyGiven: [[[{ id: 1n, doc: MORE }]], [[{ id: 1n }]], [[{ id: 1n, name: 'x' }, { id: 1n + 1n }]], [[]]],
      updateTwo: [[1n, 'x', 2n, undefined], [1n, undefined, 2n, undefined]],
      updateInSlices: [[[{ id: 1n, name: 'x' }, { id: 2n }, { id: 1n }, { id: 2n }, { id: 2n, name: 'y' }]]],
      updateSomeInSlices: [[[{ id: 1n, word: 'a', name: 'x' }, { id: 2n, word: 'b' }, { id: 1n, word: 'c' }]]],
      word: [[1n, 'a "b"', NULLS], [1n, '{"c":1}', FULL]],
    },
  }, dialect);

  it('has the fields the caller gave, and no other', async () => {
    await Middleware.run(async () => {
      await seed();
      await DBModel.transaction(() => methods.createMany([{ id: 2n, doc: LEAST, docs: [NULLS] }]));
      const row = await Papers.findOne([[Papers.id, 2n]]);
      expect(row?.doc).toEqual({ title: 'a' });
      expect(row?.docs).toEqual([{ title: 'b', mark: null, size: null, place: { city: 'x', floor: null }, notes: [{ text: 'n', by: null }, { text: 'm' }] }]);
    });
  });

  // @verifies FR-011-02
  it('is read as it was written, and a null in one is no null of the column', async () => {
    for (const writes of [own, methods]) {
      await Middleware.run(async () => {
        await seed();
        await DBModel.transaction(async () => {
          await writes.create(2n, KINDS);
          await writes.createMany([3n, 4n].map((id) => ({ id, doc: KINDS, docs: [KINDS] })));
          await writes.update(1n, KINDS, []);
          await writes.update(4n, null, [KINDS, {}]);
        });
        const rows = await Papers.find([], { order: Papers.id.asc() });
        expect(rows.map((r) => [r.id, r.doc, r.docs])).toStrictEqual([[1n, KINDS, []], [2n, KINDS, null], [3n, KINDS, [KINDS]], [4n, null, [KINDS, {}]]]);
        expect((await Papers.find([[Papers.doc, null]])).map((r) => r.id)).toEqual([4n]);
      });
    }
  });
});

// @verifies GEN-12-3, FR-011-02
describe.each(DIALECTS)('a JSON document that has fields its type does not, read on %s', (dialect) => {
  const json = dialect === 'sqlite' ? 'TEXT' : dialect === 'postgres' ? 'JSONB' : 'JSON';
  boundAndDirect({
    source: 'test/integration/authored/documents-repo.ts',
    behavior: 'DocumentReads',
    target: DocumentReads,
    tables: ['jd_items'],
    schema: () => ['DROP TABLE IF EXISTS jd_items', `CREATE TABLE jd_items (id BIGINT PRIMARY KEY, name TEXT, doc ${json}, docs ${json}, word ${json})`, `INSERT INTO jd_items (id, doc) VALUES (1, '{"title":"old","unknown":{"deep":[1]}}'), (2, '{"title":"水","none":{},"notes":[],"half":1234.5678,"serial":"9007199254740993","open":true,"mark":null}'), (3, 'null'), (4, NULL), (5, '{}'), (6, '[]')`],
    calls: { read: [1n, 2n, 3n, 4n, 5n, 6n].map((id) => [id]) },
  }, dialect);
});
