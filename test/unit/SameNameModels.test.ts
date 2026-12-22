/** A relation reads the model its key names, whatever other model shares that model's class name (#437). */
import 'reflect-metadata';
import { beforeAll, describe, expect, it } from 'vitest';
import { DBModel, belongsTo, column, createColumn, hasMany, hasOne, model } from '../../src';
import type { ColumnsOf } from '../../src';

const memory = () => DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);
const Base = memory();
const OtherBase = memory();

/** One file's models: every call declares its own `TeamModel` and `MemberModel`. */
function declareModels(prefix: string, Db: typeof Base) {
  @model(`${prefix}_member`)
  class MemberModel extends Db {
    @column.number({ primaryKey: true }) id?: number;
    @column.number() team_id?: number;
    @column() region?: string;
    @column() source?: string;
    @belongsTo(() => [Member.team_id, Team.id]) declare team: Promise<TeamModel | null>;
  }
  const Member = MemberModel as typeof MemberModel & ColumnsOf<MemberModel>;
  @model(`${prefix}_team`)
  class TeamModel extends Db {
    @column.number({ primaryKey: true }) id?: number;
    @column() region?: string;
    @column() source?: string;
    @hasMany(() => [Team.id, Member.team_id]) declare members: Promise<MemberModel[]>;
    @hasMany(() => [[Team.id, Member.team_id], [Team.region, Member.region]]) declare regionMembers: Promise<MemberModel[]>;
    @hasOne(() => [Team.id, Member.team_id]) declare member: Promise<MemberModel | null>;
  }
  const Team = TeamModel as typeof TeamModel & ColumnsOf<TeamModel>;
  return { prefix, Db, Member, Team };
}

const files = [declareModels('a', Base), declareModels('b', Base), declareModels('c', OtherBase)];

beforeAll(async () => {
  for (const { prefix, Db } of files) {
    await Db.execute(`CREATE TABLE ${prefix}_team (id INTEGER PRIMARY KEY, region TEXT, source TEXT)`);
    await Db.execute(`CREATE TABLE ${prefix}_member (id INTEGER PRIMARY KEY, team_id INTEGER, region TEXT, source TEXT)`);
    await Db.execute(`INSERT INTO ${prefix}_team VALUES (1, 'east', '${prefix}')`);
    await Db.execute(`INSERT INTO ${prefix}_member VALUES (1, 1, 'east', '${prefix}')`);
  }
});

describe.each(files)('models of $prefix', ({ prefix, Member, Team }) => {
  it.each(['members', 'regionMembers', 'member'] as const)('%s', async (relation) => {
    const [team] = await Team.find([]);
    const [member] = [await team[relation]].flat();
    expect(member).toBeInstanceOf(Member);
    expect(member!.source).toBe(prefix);
  });

  it('team', async () => {
    const [member] = await Member.find([]);
    const team = await member.team;
    expect(team).toBeInstanceOf(Team);
    expect(team!.source).toBe(prefix);
  });
});

it('a key column made with createColumn names its target by class name', async () => {
  @model('bare_member')
  class BareMemberModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.number() team_id?: number;
  }
  @model('bare_team')
  class BareTeamModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @hasMany(() => [(BareTeamModel as typeof BareTeamModel & ColumnsOf<BareTeamModel>).id, createColumn('team_id', 'bare_member', 'BareMemberModel')])
    declare members: Promise<BareMemberModel[]>;
  }
  await Base.execute('CREATE TABLE bare_member (id INTEGER PRIMARY KEY, team_id INTEGER)');
  await Base.execute('CREATE TABLE bare_team (id INTEGER PRIMARY KEY)');
  await Base.execute('INSERT INTO bare_member VALUES (7, 1)');
  await Base.execute('INSERT INTO bare_team VALUES (1)');
  const [team] = await BareTeamModel.find([]);
  const members = await team.members;
  expect(members.map((m) => m.id)).toEqual([7]);
  expect(members[0]).toBeInstanceOf(BareMemberModel);
});
