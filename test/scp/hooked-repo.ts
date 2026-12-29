/** A repository whose file registers a middleware with a hook of each kind ({@link ./hooked.test.ts}). */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { DBModel } from '../../src';
import { User } from './emit-models';

const passes = async (_model: unknown, next: (...a: unknown[]) => Promise<unknown>, ...args: unknown[]): Promise<unknown> => next(...args);
export const KINDS = ['find', 'findOne', 'findById', 'count', 'create', 'createMany', 'update', 'updateMany', 'delete'] as const;
export const hookOf = (kinds: readonly string[]) => DBModel.createMiddleware(Object.fromEntries(kinds.map((kind) => [kind, passes])) as never);
export const off = DBModel.use(hookOf(KINDS));

/** Each method is of the kind it is named after. */
export class Hooked {
  @behavior static async find() { return await User.find([]); }
  @behavior static async findOne(id: bigint) { return await User.findOne([[User.id, id]]); }
  @behavior static async findById(id: bigint) { return await User.findById({ values: [[id]] }); }
  @behavior static async count() { return await User.count([]); }
  @behavior static async create(name: string) { await User.create([[User.name, name]]); }
  @behavior static async createMany(names: string[]) { await User.createMany(names.map((name) => [[User.name, name]] as const)); }
  @behavior static async update(id: bigint, name: string) { await User.update([[User.id, id]], [[User.name, name]]); }
  @behavior static async updateMany(rows: { readonly id: bigint; readonly name: string }[]) {
    await User.updateMany(rows.map((r) => [[User.id, r.id], [User.name, r.name]] as const), { keyColumns: User.id });
  }
  @behavior static async delete(id: bigint) { await User.delete([[User.id, id]]); }
}
