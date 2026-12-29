// 範囲の両端の外に、片側の条件だけを満たす投稿が 1 行ずつ残る。
// @implements GEN-2
const bounds = { first: 11, end: 12 };

// @implements GEN-2
const postsState = ['SELECT id, author_id, title, status, created_at FROM conf_posts ORDER BY id'];

// @implements GEN-2
export const exec = [
  {
    id: 'postsByMixedBounds: read inside both bounds',
    entry: 'postsByMixedBounds',
    input: bounds,
    verifies: ['FR-021-02'],
  },
  {
    id: 'countByMixedBounds: count inside both bounds',
    entry: 'countByMixedBounds',
    input: bounds,
    verifies: ['FR-021-02'],
  },
  {
    id: 'updateByMixedBounds: retain both outside titles',
    entry: 'updateByMixedBounds',
    input: { ...bounds, title: 'revised' },
    writes: true,
    dbState: postsState,
    verifies: ['FR-021-02'],
  },
  {
    id: 'deleteByMixedBounds: retain both outside posts',
    entry: 'deleteByMixedBounds',
    input: bounds,
    writes: true,
    dbState: postsState,
    verifies: ['FR-021-02'],
  },
];

// @implements GEN-2
export const guard = [];
