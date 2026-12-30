//! The relations of rows that were read: read when they are used, for all the rows read together ([`related`]).

use std::any::Any;
use std::borrow::Borrow;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::hash::{BuildHasher, BuildHasherDefault, Hash, Hasher, RandomState};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard, OnceLock, PoisonError};

use crate::leaves;
use crate::query::{_Pair, many_cells, Key, KeyCell, KeyId};
use crate::wire::BehaviorError;

/// What a row keeps of the rows it was read with: their keys, and the relations read for them. It is no part of the value of
/// the row: every one is equal to another, and prints as nothing. That of a row the application made is empty.
// @implements REL-8
#[derive(Clone, Default)]
pub struct RowGroup(OnceLock<Arc<Group>>);

impl PartialEq for RowGroup {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}

impl std::fmt::Debug for RowGroup {
    fn fmt(&self, _: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        Ok(())
    }
}

impl RowGroup {
    /// Have the relations of the row, and of those it was read with, read again when they are next used.
    // @implements REL-7
    pub fn clear_relations(&self) {
        let mut slot = self.0.get().map(|g| &g.relations);
        while let Some(node) = slot.and_then(OnceLock::get) {
            node.cleared.store(true, Ordering::Release);
            slot = Some(&node.next);
        }
    }
}

/// The row of a model with relations, as the generated code has it.
// @implements REL-8
pub trait WithRelations {
    #[doc(hidden)]
    fn _row_group(&mut self) -> &mut RowGroup;
    /// Give `keys` the value of each column the relations of the row are keyed on.
    #[doc(hidden)]
    fn _relation_keys(&self, keys: &mut RowKeys);
}

/// Shared by the rows read together. It has their keys, not the rows: those are the application's.
struct Group {
    names: &'static str,
    keys: RowKeys,
    /// The first of the relations, each with the next: what one read stays where it is, so a row can lend it.
    relations: OnceLock<Box<Node>>,
}

struct Node {
    name: &'static str,
    /// Of one row, whose key was changed since the rows were read.
    of: Option<Hashed<KeyOf>>,
    cleared: AtomicBool,
    relation: Box<dyn Any + Send + Sync>,
    next: OnceLock<Box<Node>>,
}

/// The values the rows read together have in the columns their relations are keyed on.
// @implements REL-8
#[derive(Default)]
pub struct RowKeys {
    columns: Vec<KeyColumn>,
    rows: usize,
}

enum KeyColumn {
    Ints(Vec<Option<i64>>),
    Floats(Vec<Option<f64>>),
    Bools(Vec<Option<bool>>),
    /// The texts one after another, and where each ends: a row costs no allocation of its own.
    Texts(String, Vec<Option<usize>>),
}

impl RowKeys {
    pub fn int(&mut self, column: usize, value: Option<i64>) {
        if self.columns.len() == column {
            self.columns
                .push(KeyColumn::Ints(Vec::with_capacity(self.rows)));
        }
        if let KeyColumn::Ints(ints) = &mut self.columns[column] {
            ints.push(value);
        }
    }

    pub fn float(&mut self, column: usize, value: Option<f64>) {
        if self.columns.len() == column {
            self.columns.push(KeyColumn::Floats(Vec::new()));
        }
        if let KeyColumn::Floats(floats) = &mut self.columns[column] {
            floats.push(value);
        }
    }

    pub fn boolean(&mut self, column: usize, value: Option<bool>) {
        if self.columns.len() == column {
            self.columns.push(KeyColumn::Bools(Vec::new()));
        }
        if let KeyColumn::Bools(bools) = &mut self.columns[column] {
            bools.push(value);
        }
    }

    pub fn text(&mut self, column: usize, value: Option<&str>) {
        if self.columns.len() == column {
            // Keys of one column are mostly of one length (a uuid), so the first gives the size of all.
            self.columns.push(KeyColumn::Texts(
                String::with_capacity(value.map_or(0, str::len) * self.rows),
                Vec::with_capacity(self.rows),
            ));
        }
        if let KeyColumn::Texts(all, ends) = &mut self.columns[column] {
            all.push_str(value.unwrap_or_default());
            ends.push(value.map(|_| all.len()));
        }
    }
}

/// A key as [`RowKeys`] has it: of one column, or of several.
pub trait RowKey: Key + Clone {
    #[doc(hidden)]
    fn of(columns: &mut dyn Iterator<Item = &KeyColumnAt<'_>>, at: usize) -> Option<Self>;
}

#[doc(hidden)]
pub struct KeyColumnAt<'g>(&'g KeyColumn);

impl RowKey for i64 {
    fn of(columns: &mut dyn Iterator<Item = &KeyColumnAt<'_>>, at: usize) -> Option<Self> {
        match columns.next()?.0 {
            KeyColumn::Ints(ints) => ints[at],
            _ => None,
        }
    }
}

impl RowKey for f64 {
    fn of(columns: &mut dyn Iterator<Item = &KeyColumnAt<'_>>, at: usize) -> Option<Self> {
        match columns.next()?.0 {
            KeyColumn::Floats(floats) => floats[at],
            _ => None,
        }
    }
}

impl RowKey for bool {
    fn of(columns: &mut dyn Iterator<Item = &KeyColumnAt<'_>>, at: usize) -> Option<Self> {
        match columns.next()?.0 {
            KeyColumn::Bools(bools) => bools[at],
            _ => None,
        }
    }
}

impl RowKey for String {
    fn of(columns: &mut dyn Iterator<Item = &KeyColumnAt<'_>>, at: usize) -> Option<Self> {
        match columns.next()?.0 {
            KeyColumn::Texts(all, ends) => {
                let to = ends[at]?; // of a NULL first: the search passes over every NULL before it
                let from = ends[..at].iter().rev().find_map(|e| *e).unwrap_or(0);
                Some(all[from..to].to_owned())
            }
            _ => None,
        }
    }
}

impl<A: RowKey, B: RowKey> RowKey for _Pair<A, B> {
    fn of(columns: &mut dyn Iterator<Item = &KeyColumnAt<'_>>, at: usize) -> Option<Self> {
        let (a, b) = (A::of(columns, at), B::of(columns, at));
        Some(_Pair { a: a?, b: b? })
    }
}

/// The `rowGroup` leaf: what a row that was read with no other shares.
// @implements REL-8
pub fn row_group() -> Result<RowGroup, BehaviorError> {
    Ok(RowGroup::default())
}

/// The `joined` leaf: `rows`, those of one read, with what they share.
// @implements REL-8
pub fn joined<T: WithRelations>(
    mut rows: Vec<T>,
    names: &'static str,
) -> Result<Vec<T>, BehaviorError> {
    let mut keys = RowKeys {
        rows: rows.len(),
        ..RowKeys::default()
    };
    for row in rows.iter() {
        row._relation_keys(&mut keys);
    }
    let group = Arc::new(Group {
        names,
        keys,
        relations: OnceLock::new(),
    });
    for row in &mut rows {
        row._row_group().0 = OnceLock::from(Arc::clone(&group));
    }
    Ok(rows)
}

/// The identity of a key ([`Key::cells`]).
#[derive(Clone, PartialEq, Eq)]
enum KeyOf {
    One(KeyPart),
    Many(Vec<KeyPart>),
}

#[derive(Clone, PartialEq, Eq)]
enum KeyPart {
    Int(i64),
    Text(String),
    FloatBits(u64),
    Bool(bool),
}

/// A key with its hash, which is made once: a table that grows does not read the key again.
#[derive(Clone, PartialEq, Eq)]
struct Hashed<K> {
    hash: u64,
    key: K,
}

/// A key of a table, or one that borrows its texts and is looked up in it.
trait Cells {
    fn hashed(&self) -> u64;
    fn cell(&self, at: usize) -> Option<KeyCell<'_>>;
}

impl Cells for Hashed<KeyOf> {
    fn hashed(&self) -> u64 {
        self.hash
    }
    fn cell(&self, at: usize) -> Option<KeyCell<'_>> {
        let part = match &self.key {
            KeyOf::One(a) => std::slice::from_ref(a).get(at),
            KeyOf::Many(all) => all.get(at),
        }?;
        Some(match part {
            KeyPart::Int(n) => KeyCell::Int(*n),
            KeyPart::Text(t) => KeyCell::Text(t),
            KeyPart::FloatBits(b) => KeyCell::FloatBits(*b),
            KeyPart::Bool(b) => KeyCell::Bool(*b),
        })
    }
}

impl Cells for Hashed<KeyId<'_, '_>> {
    fn hashed(&self) -> u64 {
        self.hash
    }
    fn cell(&self, at: usize) -> Option<KeyCell<'_>> {
        match (&self.key, at) {
            (KeyId::One(a), 0) | (KeyId::Two(a, _), 0) | (KeyId::Two(_, a), 1) => Some(*a),
            (KeyId::Many(all), at) => all.get(at).copied(),
            _ => None,
        }
    }
}

impl PartialEq for dyn Cells + '_ {
    fn eq(&self, other: &Self) -> bool {
        self.hashed() == other.hashed()
            && (0..)
                .map(|at| (self.cell(at), other.cell(at)))
                .take_while(|(a, b)| a.is_some() || b.is_some())
                .all(|(a, b)| a == b)
    }
}

impl Eq for dyn Cells + '_ {}

impl Hash for dyn Cells + '_ {
    fn hash<H: Hasher>(&self, state: &mut H) {
        state.write_u64(self.hashed());
    }
}

impl Hash for Hashed<KeyOf> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        state.write_u64(self.hash);
    }
}

impl<'a> Borrow<dyn Cells + 'a> for Hashed<KeyOf> {
    fn borrow(&self) -> &(dyn Cells + 'a) {
        self
    }
}

impl<'c, 'k> Hashed<KeyId<'c, 'k>> {
    fn of(key: KeyId<'c, 'k>) -> Self {
        static STATE: LazyLock<RandomState> = LazyLock::new(RandomState::new);
        let hash = STATE.hash_one(&key);
        Hashed { hash, key }
    }

    fn kept(self) -> Hashed<KeyOf> {
        Hashed {
            hash: self.hash,
            key: self.key.into(),
        }
    }
}

/// Gives a [`Hashed`] the hash it has.
#[derive(Default)]
struct Made(u64);

impl Hasher for Made {
    fn write(&mut self, _: &[u8]) {
        unreachable!("a `Hashed` writes a u64")
    }
    fn write_u64(&mut self, hash: u64) {
        self.0 = hash;
    }
    fn finish(&self) -> u64 {
        self.0
    }
}

type Hashes = BuildHasherDefault<Made>;

fn key_of<K: Key>(key: &K) -> Hashed<KeyOf> {
    let mut cells = Vec::with_capacity(K::CELLS);
    key.cells(&mut cells);
    Hashed::of(match cells[..] {
        [a] => KeyId::One(a),
        [a, b] => KeyId::Two(a, b),
        _ => KeyId::Many(&cells),
    })
    .kept()
}

impl From<KeyId<'_, '_>> for KeyOf {
    fn from(id: KeyId<'_, '_>) -> Self {
        let part = |c: &KeyCell| match *c {
            KeyCell::Int(n) => KeyPart::Int(n),
            KeyCell::Text(t) => KeyPart::Text(String::from(t)),
            KeyCell::FloatBits(b) => KeyPart::FloatBits(b),
            KeyCell::Bool(b) => KeyPart::Bool(b),
        };
        match id {
            KeyId::One(a) => KeyOf::One(part(&a)),
            KeyId::Two(a, b) => KeyOf::Many(vec![part(&a), part(&b)]),
            KeyId::Many(cells) => KeyOf::Many(cells.iter().map(part).collect()),
        }
    }
}

/// The children of the rows read together.
enum Children<C> {
    /// They are all of one row.
    OfOne(Vec<C>),
    ByKey(HashMap<Hashed<KeyOf>, Vec<C>, Hashes>),
}

/// The keys the children were read for.
type Known = OnceLock<HashSet<Hashed<KeyOf>, Hashes>>;

impl<C> Children<C> {
    fn by_key<K: Key>(children: Vec<C>, keys: &[Option<K>]) -> Self {
        // A key is looked up as it is, and copied once for all its children: a child costs no allocation of its own.
        let all = many_cells(keys.iter().flatten(), keys.len());
        let mut many = all.chunks_exact(K::CELLS);
        let mut of = HashMap::<Hashed<KeyOf>, Vec<C>, Hashes>::default();
        let mut cells = Vec::with_capacity(2);
        for (child, key) in children.into_iter().zip(keys) {
            let Some(key) = key else { continue };
            let id = Hashed::of(KeyId::of(key, &mut cells, &mut many));
            match of.get_mut(&id as &dyn Cells) {
                Some(all) => all.push(child),
                None => drop(of.insert(id.kept(), vec![child])),
            }
        }
        Children::ByKey(of)
    }

    /// The children of a key they were read for.
    fn of(&self, key: &Hashed<KeyOf>) -> &[C] {
        match self {
            Children::OfOne(all) => all,
            Children::ByKey(of) => of.get(key).map_or(&[], Vec::as_slice),
        }
    }
}

/// One relation of the rows read together.
// @implements REL-8, REL-6
struct Relation<C> {
    children: OnceLock<Children<C>>,
    known: Known,
    reads: Mutex<Vec<Arc<Read>>>,
    ended: Condvar,
}

/// A read of a relation: the transaction it is in (0: none), and its failure.
struct Read {
    tx: usize,
    failure: OnceLock<BehaviorError>,
}

impl<C> Relation<C> {
    fn new() -> Self {
        Relation {
            children: OnceLock::new(),
            known: Known::new(),
            reads: Mutex::default(),
            ended: Condvar::new(),
        }
    }

    fn reads(&self) -> MutexGuard<'_, Vec<Arc<Read>>> {
        self.reads.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The children, read by `read` when no one has. Those that ask while they are being read wait, and have its failure;
    /// the next one reads again.
    fn of(
        &self,
        read: impl FnOnce() -> Result<Children<C>, BehaviorError>,
    ) -> Result<&Children<C>, BehaviorError> {
        if let Some(children) = self.children.get() {
            return Ok(children);
        }
        let tx = leaves::current_transaction();
        let mut reads = self.reads();
        // A read outside this transaction may be waiting for the connection the transaction holds.
        if let Some(other) = reads.iter().find(|r| tx == 0 || r.tx == tx).cloned() {
            while reads.iter().any(|r| Arc::ptr_eq(r, &other)) {
                reads = (self.ended.wait(reads)).unwrap_or_else(PoisonError::into_inner);
            }
            if let Some(failure) = other.failure.get() {
                return Err(failure.clone());
            }
        }
        if let Some(children) = self.children.get() {
            return Ok(children);
        }
        let mine = Arc::new(Read {
            tx,
            failure: OnceLock::new(),
        });
        reads.push(Arc::clone(&mine));
        drop(reads);
        let _end = End(self, &mine); // also when `read` panics
        match read() {
            Ok(children) => Ok(self.children.get_or_init(|| children)),
            Err(e) => {
                let _ = mine.failure.set(e.clone());
                Err(e)
            }
        }
    }
}

struct End<'r, C>(&'r Relation<C>, &'r Arc<Read>);

impl<C> Drop for End<'_, C> {
    fn drop(&mut self) {
        self.0.reads().retain(|r| !Arc::ptr_eq(r, self.1));
        self.0.ended.notify_all();
    }
}

impl Group {
    /// The relation `name` of the group, or that of the one row of the key `of`.
    fn relation<C: Send + Sync + 'static>(
        &self,
        name: &'static str,
        of: Option<&Hashed<KeyOf>>,
    ) -> &Relation<C> {
        let mut slot = &self.relations;
        loop {
            let node = slot.get_or_init(|| {
                Box::new(Node {
                    name,
                    of: of.cloned(),
                    cleared: AtomicBool::new(false),
                    relation: Box::new(Relation::<C>::new()),
                    next: OnceLock::new(),
                })
            });
            if node.name == name && node.of.as_ref() == of && !node.cleared.load(Ordering::Acquire)
            {
                if let Some(relation) = node.relation.downcast_ref() {
                    return relation;
                }
            }
            slot = &node.next;
        }
    }

    /// The keys the rows have in `columns` (`tenant_id,id`), without the NULLs.
    fn keys<K: RowKey>(&self, columns: &str) -> Vec<Option<K>> {
        let of: Vec<KeyColumnAt> = (columns.split(','))
            .filter_map(|c| self.names.split(',').position(|n| n == c))
            .map(|i| KeyColumnAt(&self.keys.columns[i]))
            .collect();
        (0..self.keys.rows)
            .map(|at| K::of(&mut of.iter(), at))
            .collect()
    }
}

/// The children the row of `key` has in the relation `name`, whose keys are in `columns`. They are read when a row first uses
/// the relation, by `read`, for all the rows it was read with; `child_key` is the key a child is of. Those that ask while
/// they are being read wait for them. A failure is not kept. No key has none, and sends nothing. A row whose key was changed
/// since it was read reads for itself.
// @implements REL-8, REL-6, REL-5
pub fn related<'r, C: Send + Sync + 'static, K: RowKey>(
    row: &'r RowGroup,
    name: &'static str,
    columns: &str,
    key: Option<&K>,
    read: impl Fn(Vec<K>) -> Result<Vec<C>, BehaviorError>,
    child_key: impl Fn(&C) -> Option<K>,
) -> Result<&'r [C], BehaviorError> {
    related_by(row, name, columns, key, &read, |keys| {
        let children = read(keys)?;
        let keys: Vec<Option<K>> = children.iter().map(&child_key).collect();
        Ok(Children::by_key(children, &keys))
    })
}

/// [`related`] of a relation whose key has a text, which the database may take for equal to one that is written otherwise:
/// `equal` asks it for the keys equal to those without a child ([`keys_to_match`], which `always` is of).
// @implements REL-8, REL-1
#[allow(clippy::too_many_arguments)]
pub fn related_by_text<'r, C: Clone + Send + Sync + 'static, K: RowKey>(
    row: &'r RowGroup,
    name: &'static str,
    columns: &str,
    key: Option<&K>,
    read: impl Fn(Vec<K>) -> Result<Vec<C>, BehaviorError>,
    child_key: impl Fn(&C) -> Option<K>,
    equal: impl Fn(Vec<K>) -> Result<Vec<_Pair<i64, K>>, BehaviorError>,
    always: bool,
) -> Result<&'r [C], BehaviorError> {
    related_by(row, name, columns, key, &read, |keys| {
        let children = read(keys.clone())?;
        let child_keys: Vec<Option<K>> = children.iter().map(&child_key).collect();
        let asked = keys_to_match(&keys, &child_keys, always)?;
        if asked.is_empty() {
            return Ok(Children::by_key(children, &child_keys));
        }
        let equal = equal(asked.clone())?;
        let (child_keys, children): (Vec<_>, Vec<_>) =
            with_equal_keys(&children, &child_keys, &asked, &equal)?
                .into_iter()
                .map(|child| (Some(child.a), child.b))
                .unzip();
        Ok(Children::by_key(children, &child_keys))
    })
}

/// The `keysToMatch` leaf: the `keys` to ask the database about, which of its keys are equal to them: all, when a child has a key
/// that is written as none of them is; else, with `always`, those without a child; else none.
// @implements REL-1
pub fn keys_to_match<K: Key + Clone>(
    keys: impl AsRef<[K]>,
    child_keys: impl AsRef<[Option<K>]>,
    always: bool,
) -> Result<Vec<K>, BehaviorError> {
    let keys = keys.as_ref();
    let child_keys = child_keys.as_ref();
    // The keys are looked up as they are: a child costs no copy of its key.
    let (own, of_children) = (
        many_cells(keys.iter(), keys.len()),
        many_cells(child_keys.iter().flatten(), child_keys.len()),
    );
    let mut many = own.chunks_exact(K::CELLS);
    let mut cells = Vec::with_capacity(2);
    let known: HashMap<KeyId, usize> = keys
        .iter()
        .map(|key| KeyId::of(key, &mut cells, &mut many))
        .zip(0..)
        .collect();
    let mut many = of_children.chunks_exact(K::CELLS);
    let mut met = vec![false; keys.len()];
    for key in child_keys.iter().flatten() {
        match known.get(&KeyId::of(key, &mut cells, &mut many)) {
            Some(&at) => met[at] = true,
            None => return Ok(keys.to_vec()),
        }
    }
    let asks = always && met.contains(&true);
    let asked = keys.iter().zip(met).filter(|(_, met)| asks && !met);
    Ok(asked.map(|(key, _)| key.clone()).collect())
}

/// The `withEqualKeys` leaf: the `children` in their order, each after its key, and once more after every other key of `asked`
/// the database takes for equal to that: `equal` has the number of the key in `asked`, from 1, and the key of a child. One without
/// a key is of none.
// @implements REL-1
pub fn with_equal_keys<K: Key + Clone, C: Clone>(
    children: impl AsRef<[C]>,
    child_keys: impl AsRef<[Option<K>]>,
    asked: impl AsRef<[K]>,
    equal: impl AsRef<[_Pair<i64, K>]>,
) -> Result<Vec<_Pair<K, C>>, BehaviorError> {
    let (children, child_keys, asked) = (children.as_ref(), child_keys.as_ref(), asked.as_ref());
    let mut others = HashMap::<Hashed<KeyOf>, BTreeSet<usize>, Hashes>::default();
    for pair in equal.as_ref() {
        let at = usize::try_from(pair.a - 1).unwrap_or(usize::MAX);
        let id = key_of(&pair.b);
        if asked.get(at).is_some_and(|key| key_of(key) != id) {
            others.entry(id).or_default().insert(at);
        }
    }
    let all = many_cells(child_keys.iter().flatten(), child_keys.len());
    let (mut cells, mut many) = (Vec::with_capacity(2), all.chunks_exact(K::CELLS));
    let mut found = Vec::with_capacity(children.len());
    for (child, key) in children.iter().zip(child_keys) {
        let Some(key) = key else { continue };
        let id = Hashed::of(KeyId::of(key, &mut cells, &mut many));
        let more = others.get(&id as &dyn Cells).into_iter().flatten();
        for of in std::iter::once(key).chain(more.filter_map(|&at| asked.get(at))) {
            found.push(_Pair {
                a: of.clone(),
                b: child.clone(),
            });
        }
    }
    Ok(found)
}

/// [`related`], the children of several keys read and put by `load`.
fn related_by<'r, C: Send + Sync + 'static, K: RowKey>(
    row: &'r RowGroup,
    name: &'static str,
    columns: &str,
    key: Option<&K>,
    read: &impl Fn(Vec<K>) -> Result<Vec<C>, BehaviorError>,
    load: impl Fn(Vec<K>) -> Result<Children<C>, BehaviorError>,
) -> Result<&'r [C], BehaviorError> {
    let Some(key) = key else { return Ok(&[]) };
    let group = row.0.get_or_init(|| {
        Arc::new(Group {
            names: "",
            keys: RowKeys::default(),
            relations: OnceLock::new(),
        })
    });
    let made = group.keys.rows == 0; // by the application
    let id = key_of(key);
    let relation = group.relation::<C>(name, None);
    let children = relation.of(|| {
        let keys = match made {
            true => vec![key.clone()],
            false => crate::query::distinct(group.keys::<K>(columns))?,
        };
        if keys.len() != 1 {
            return load(keys);
        }
        let children = read(keys)?;
        if made {
            let _ = relation.known.set(HashSet::from_iter([id.clone()]));
        }
        Ok(Children::OfOne(children))
    })?;
    let found = match children {
        Children::ByKey(of) => of.contains_key(&id),
        Children::OfOne(_) => false,
    };
    let known = || {
        group
            .keys::<K>(columns)
            .iter()
            .flatten()
            .map(key_of)
            .collect()
    };
    if found || relation.known.get_or_init(known).contains(&id) {
        return Ok(children.of(&id));
    }
    let alone = group.relation::<C>(name, Some(&id));
    let children = alone.of(|| read(vec![key.clone()]).map(Children::OfOne))?;
    Ok(children.of(&id))
}

/// Give the rows of a group the children a method read for them, as [`related`] would.
// @implements REL-8
fn loaded<C: Send + Sync + 'static>(row: &RowGroup, name: &'static str, children: Children<C>) {
    if let Some(group) = row.0.get() {
        let _ = group.relation::<C>(name, None).children.set(children);
    }
}

/// The `loadedMany` leaf: the relation of the rows a method read together. `child_keys` is the key each child is of.
// @implements REL-8
pub fn loaded_many<P: WithRelations, C: Send + Sync + 'static, K: Key>(
    mut parents: Vec<P>,
    name: &'static str,
    children: Vec<C>,
    child_keys: impl AsRef<[Option<K>]>,
) -> Result<Vec<P>, BehaviorError> {
    if let Some(parent) = parents.first_mut() {
        let children = Children::by_key(children, child_keys.as_ref());
        loaded(parent._row_group(), name, children);
    }
    Ok(parents)
}

/// The `loadedOne` leaf: the relation of the one row a method read.
// @implements REL-8
pub fn loaded_one<P: WithRelations, C: Send + Sync + 'static>(
    mut parent: P,
    name: &'static str,
    children: Vec<C>,
) -> Result<P, BehaviorError> {
    loaded(parent._row_group(), name, Children::OfOne(children));
    Ok(parent)
}

/// The `heldIn` leaf: the children a method has read for the row of `key`, by [`loaded_one`] or [`loaded_many`], in what the
/// row shares: they are made already. `none` when it has none.
// @implements REL-8
pub fn held_in<C: Clone + Send + Sync + 'static, K: Key>(
    group: RowGroup,
    name: &'static str,
    key: Option<K>,
    none: Vec<C>,
) -> Result<Vec<C>, BehaviorError> {
    let (Some(group), Some(key)) = (group.0.get(), key) else {
        return Ok(none);
    };
    let children = group.relation::<C>(name, None).children.get();
    Ok(children.map_or(none, |c| c.of(&key_of(&key)).to_vec()))
}

/// The key of two values, none when one of them is missing.
// @implements REL-1
pub fn pair_of<A, B>(a: Option<A>, b: Option<B>) -> Option<_Pair<A, B>> {
    Some(_Pair { a: a?, b: b? })
}
