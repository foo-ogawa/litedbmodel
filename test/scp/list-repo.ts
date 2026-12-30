/** Models of one table, each with its column `v` declared a list of another type. */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, model } from '../../src';

@model('list_rows')
export class Texts extends DBModel {
  @column.stringArray() v?: string[];
}
@model('list_rows')
export class Ints extends DBModel {
  @column.intArray() v?: number[];
}
@model('list_rows')
export class Numbers extends DBModel {
  @column.numericArray() v?: (number | null)[];
}
@model('list_rows')
export class Flags extends DBModel {
  @column.booleanArray() v?: (boolean | null)[];
}
@model('list_rows')
export class Times extends DBModel {
  @column.datetimeArray() v?: (string | null)[];
}

/** No method gives the application a row of the model. */
export class ListValues {
  @behavior static async timesOf() {
    const rows = await Times.find([]);
    return rows.map((r) => ({ v: r.v ?? null }));
  }
}

export class Lists {
  @behavior static async texts() {
    return await Texts.find([]);
  }
  @behavior static async ints() {
    return await Ints.find([]);
  }
  @behavior static async numbers() {
    return await Numbers.find([]);
  }
  @behavior static async flags() {
    return await Flags.find([]);
  }
  @behavior static async times() {
    return await Times.find([]);
  }
  @behavior static async textsOf() {
    const rows = await Texts.find([]);
    return rows.map((r) => ({ v: r.v ?? null }));
  }
  @behavior static async intsOf() {
    const rows = await Ints.find([]);
    return rows.map((r) => ({ v: r.v ?? null }));
  }
  @behavior static async numbersOf() {
    const rows = await Numbers.find([]);
    return rows.map((r) => ({ v: r.v ?? null }));
  }
  @behavior static async flagsOf() {
    const rows = await Flags.find([]);
    return rows.map((r) => ({ v: r.v ?? null }));
  }
  @behavior static async timesOf() {
    const rows = await Times.find([]);
    return rows.map((r) => ({ v: r.v ?? null }));
  }
}
