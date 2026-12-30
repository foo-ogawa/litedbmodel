/** A statement whose text holds a letter of two bytes and one of four, before the place a condition is added at. */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, sql, type ColumnsOf } from '../../src';

@model('positions')
class PositionModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
}
const Position = PositionModel as typeof PositionModel & ColumnsOf<PositionModel>;

export class PositionsRepo {
  @behavior static async named(name: string) {
    return await Position.find([sql`${Position.name} <> 'é😀'`, [Position.name, name]], { order: Position.id.asc(), limit: 5 });
  }
}
