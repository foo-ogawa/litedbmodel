/** The writes of `value-places.test.ts`: each way a write has its values. */

import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, dbNow, model, SKIP, type ColumnsOf } from '../../src';

@model('vp_docs')
export class DocModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.bigint() tenant_id?: bigint;
  @column.text() slug?: string;
  @column.text() title?: string;
  @column.datetime() at?: string;
}
export const Doc = DocModel as typeof DocModel & ColumnsOf<DocModel>;

/** A key the application gives. */
@model('vp_members')
export class MemberModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) user_id?: bigint;
  @column.text() role?: string;
}
export const Member = MemberModel as typeof MemberModel & ColumnsOf<MemberModel>;

export class Writes {
  @behavior static async one(tenant: bigint, title: string) {
    await Doc.create([[Doc.tenant_id, tenant], [Doc.title, title], [Doc.at, dbNow()]]);
  }

  @behavior static async oneLeftOut(tenant: bigint, title?: string) {
    await Doc.create([[Doc.tenant_id, tenant], [Doc.slug, 's'], [Doc.title, title ?? SKIP]]);
  }

  @behavior static async upsert(tenant: bigint, slug: string, title: string) {
    return await Doc.create([[Doc.tenant_id, tenant], [Doc.slug, slug], [Doc.title, title]], { onConflict: [Doc.tenant_id, Doc.slug], onConflictUpdate: [Doc.title], returning: true });
  }

  @behavior static async member(tenant: bigint, user: bigint, role: string) {
    return await Member.create([[Member.tenant_id, tenant], [Member.user_id, user], [Member.role, role]], { returning: true });
  }

  @behavior static async members(rows: { tenant_id: bigint; user_id: bigint; role: string }[]) {
    return await Member.createMany(rows.map((r) => [[Member.tenant_id, r.tenant_id], [Member.user_id, r.user_id], [Member.role, r.role]] as const), { returning: true });
  }

  @behavior static async many(rows: { tenant_id: bigint; title?: string }[]) {
    await Doc.createMany(rows.map((r) => [[Doc.tenant_id, r.tenant_id], [Doc.title, r.title ?? SKIP]] as const));
  }

  @behavior static async change(id: bigint, title: string) {
    await Doc.update([[Doc.id, id]], [[Doc.title, title], [Doc.at, dbNow()]]);
  }

  @behavior static async changeMany(rows: { id: bigint; tenant_id: bigint; title: string }[]) {
    await Doc.updateMany(rows.map((r) => [[Doc.id, r.id], [Doc.tenant_id, r.tenant_id], [Doc.title, r.title]] as const), { keyColumns: [Doc.id] });
  }

  @behavior static async found(tenant: bigint) {
    return await Doc.find([[Doc.tenant_id, tenant]], { select: 'id, title' });
  }
}
