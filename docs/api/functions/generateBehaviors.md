[API](../README.md) / generateBehaviors

# Function: generateBehaviors()

```ts
function generateBehaviors(spec: GenerateSpec): Promise<void>;
```

Defined in: [generate.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/generate.ts)

Generate the `@behavior` methods of one class into a file.

```ts
await generateBehaviors({ source: 'src/user-repo.ts', behavior: 'UserRepo', dialect: 'postgres', lang: 'go', out: 'gen/userrepo/userrepo.go' });
```

## Parameters

| Parameter | Type |
| ------ | ------ |
| `spec` | [`GenerateSpec`](../interfaces/GenerateSpec.md) |

## Returns

`Promise<void>`


<!--@embedoc:api_examples name="generateBehaviors"-->
## Examples

```ts
// src/user-repo.ts
import { behavior } from 'behavior-contracts';
import { column, DBModel, hasMany, model } from 'litedbmodel';

@model('posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
}
export const Post = PostModel.asModel();

@model('users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @hasMany(() => [User.id, Post.author_id]) declare posts: Promise<PostModel[]>;
}
export const User = UserModel.asModel();

export class UserRepo {
  @behavior static async withPosts(id: bigint) {
    const user = await User.findOne([[User.id, id]]);
    await user?.posts;
    return user;
  }
}
```

```ts
// generate.ts, run with: npx tsx generate.ts
import { generateBehaviors } from 'litedbmodel';

const repo = { source: 'src/user-repo.ts', behavior: 'UserRepo', dialect: 'sqlite' } as const;
await generateBehaviors({ ...repo, lang: 'typescript', out: 'src/user-repo.generated.ts' });
await generateBehaviors({ ...repo, lang: 'go', out: 'gen/userrepo/userrepo.go' });
```

```ts
// src/titles.ts
import { Middleware } from 'litedbmodel';
import './user-repo.generated.js'; // UserRepo runs the generated code from here on
import { UserRepo } from './user-repo.js';

export function titlesOf(id: bigint): Promise<(string | undefined)[]> {
  return Middleware.run(async () => {
    const user = await UserRepo.withPosts(id);
    return ((await user?.posts) ?? []).map((post) => post.title);
  });
}
```

```ts
const user = await UserRepo.withPosts(1n);
const titles = ((await user?.posts) ?? []).map((post) => post.title);
```
<!--@embedoc:end-->
