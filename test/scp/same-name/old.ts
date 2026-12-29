/** One of two modules with a model of the same name, of the same columns, and of another table ({@link ../lower.test.ts}). */
import { column, DBModel, hasMany, model, type ColumnsOf } from '../../../src';

@model('old_drawer_parts') class DrawerPartModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() drawer_id?: bigint;
}
@model('old_drawers') export class DrawerModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @hasMany(() => [(DrawerModel as typeof DrawerModel & ColumnsOf<DrawerModel>).id, (DrawerPartModel as typeof DrawerPartModel & ColumnsOf<DrawerPartModel>).drawer_id]) declare parts: Promise<DrawerPartModel[]>;
}
