/**
 * The operations of layer 1: those of the cross-language bench (`../crosslang/behaviors.ts`) whose rows have no relation.
 * The rows of a model with relations are read by the runtime with what they share, which no leaf of the bench can make:
 * layer 2 has them.
 */

// @implements BENCH-2
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../dist/index.cjs';

// @implements BENCH-2
@model('benchmark_users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.text() email?: string;
  @column.text() name?: string;
}
// @implements BENCH-2
const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

// @implements BENCH-2
interface NewUser { email: string; name: string }

// @implements BENCH-2
export class Flat {
  // @implements BENCH-2
  @behavior static async findUnique(email: string) {
    return await User.findOne([[User.email, email]]);
  }

  // @implements BENCH-2
  @behavior static async findAll() {
    return await User.find([], { order: User.id.asc(), limit: 100 });
  }

  // @implements BENCH-2
  @behavior static async create(email: string, name: string) {
    await User.create([[User.email, email], [User.name, name]]);
  }

  // @implements BENCH-2
  @behavior static async createMany(rows: NewUser[]) {
    await User.createMany(rows.map((r) => [[User.email, r.email], [User.name, r.name]] as const));
  }
}
