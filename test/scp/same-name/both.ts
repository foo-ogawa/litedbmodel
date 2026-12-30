/** Two models of one name, each of a module of its own, read by one class ({@link ../lower.test.ts}). */
import { behavior } from 'behavior-contracts';
import { DrawerModel } from './now';
import { DrawerModel as OldDrawerModel } from './old';

export class OneClassName {
  @behavior static async drawers() { const now = await DrawerModel.find([]); const old = await OldDrawerModel.find([]); return { now, old }; }
}
