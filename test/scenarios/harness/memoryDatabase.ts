import { ObjectId, type Db } from "mongodb";

type Doc = Record<string, unknown> & { _id?: ObjectId };
type Filter = Record<string, unknown>;
type Update = Record<string, Record<string, unknown> | undefined>;

export type MemoryCollection = ReturnType<typeof createMemoryCollection>;
export type MemoryDatabase = ReturnType<typeof createMemoryDatabase>;

/**
 * An in-memory stand-in for the MongoDB database the deployment manager writes
 * to, so scenarios run the real task scheduling, claiming and job writes.
 * It supports the query and update operators those writes use; anything else
 * throws, so a scenario never silently passes on an unsupported query.
 */
export function createMemoryDatabase() {
  const collections = new Map<string, MemoryCollection>();
  const collection = (name: string): MemoryCollection => {
    let existing = collections.get(name);
    if (!existing) {
      existing = createMemoryCollection();
      collections.set(name, existing);
    }
    return existing;
  };

  return {
    collection,
    /** The repository facade (`getRepository`, `TasksRepository`, …) over the same collections. */
    repository: (name: string) => {
      const col = collection(name);
      return {
        collection: col,
        findOne: (filter: Filter) => col.findOne(filter),
        findAll: (filter: Filter) => col.find(filter).toArray(),
        count: (filter: Filter) => col.countDocuments(filter),
        create: async (doc: Doc) => ({ ...doc, _id: (await col.insertOne(doc)).insertedId }),
        update: (filter: Filter, set: Doc) => col.findOneAndUpdate(filter, { $set: set }),
        delete: (filter: Filter) => col.deleteMany(filter),
      };
    },
    db: { collection } as unknown as Db,
  };
}

function createMemoryCollection() {
  const docs: Doc[] = [];

  const find = (filter: Filter = {}) => {
    const found = docs.filter((doc) => matches(doc, filter)).map(clone);
    return {
      sort: (spec: Record<string, 1 | -1>) => {
        const [[field, order]] = Object.entries(spec);
        found.sort((a, b) => order * compare(readPath(a, field), readPath(b, field)));
        return { toArray: async () => found };
      },
      toArray: async () => found,
    };
  };

  const updateOne = async (filter: Filter, update: Update, options: { upsert?: boolean } = {}) => {
    const doc = docs.find((candidate) => matches(candidate, filter));
    if (doc) {
      applyUpdate(doc, update, false);
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
    }
    if (!options.upsert) return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    const inserted: Doc = { _id: new ObjectId(), ...equalityFields(filter) };
    applyUpdate(inserted, update, true);
    docs.push(inserted);
    return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: inserted._id };
  };

  return {
    find,
    findOne: async (filter: Filter = {}) => {
      const doc = docs.find((candidate) => matches(candidate, filter));
      return doc ? clone(doc) : null;
    },
    countDocuments: async (filter: Filter = {}) => docs.filter((doc) => matches(doc, filter)).length,
    insertOne: async (doc: Doc) => {
      const inserted = { _id: new ObjectId(), ...clone(doc) };
      docs.push(inserted);
      return { acknowledged: true, insertedId: inserted._id };
    },
    updateOne,
    updateMany: async (filter: Filter, update: Update) => {
      const matched = docs.filter((doc) => matches(doc, filter));
      matched.forEach((doc) => applyUpdate(doc, update, false));
      return { acknowledged: true, matchedCount: matched.length, modifiedCount: matched.length };
    },
    findOneAndUpdate: async (filter: Filter, update: Update) => {
      const doc = docs.find((candidate) => matches(candidate, filter));
      if (!doc) return null;
      applyUpdate(doc, update, false);
      return clone(doc);
    },
    deleteOne: async (filter: Filter) => {
      const index = docs.findIndex((doc) => matches(doc, filter));
      if (index >= 0) docs.splice(index, 1);
      return { acknowledged: true, deletedCount: index >= 0 ? 1 : 0 };
    },
    deleteMany: async (filter: Filter) => {
      const kept = docs.filter((doc) => !matches(doc, filter));
      const deletedCount = docs.length - kept.length;
      docs.splice(0, docs.length, ...kept);
      return { acknowledged: true, deletedCount };
    },
    /** Every stored document, for scenario assertions. */
    all: (): Doc[] => docs.map(clone),
  };
}

function matches(doc: Doc, filter: Filter): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$and") return (condition as Filter[]).every((part) => matches(doc, part));
    if (key === "$or") return (condition as Filter[]).some((part) => matches(doc, part));
    if (key === "$nor") return !(condition as Filter[]).some((part) => matches(doc, part));
    return matchesCondition(readPath(doc, key), condition);
  });
}

function matchesCondition(value: unknown, condition: unknown): boolean {
  if (!isOperatorObject(condition)) return equals(value, condition);
  return Object.entries(condition).every(([operator, operand]) => {
    switch (operator) {
      case "$eq":
        return equals(value, operand);
      case "$ne":
        return !equals(value, operand);
      case "$exists":
        return (value !== undefined) === operand;
      case "$in":
        return (operand as unknown[]).some((candidate) => equals(value, candidate));
      case "$nin":
        return !(operand as unknown[]).some((candidate) => equals(value, candidate));
      case "$gt":
        return value != null && compare(value, operand) > 0;
      case "$gte":
        return value != null && compare(value, operand) >= 0;
      case "$lt":
        return value != null && compare(value, operand) < 0;
      case "$lte":
        return value != null && compare(value, operand) <= 0;
      case "$elemMatch":
        return Array.isArray(value) && value.some((item) => matches(item as Doc, operand as Filter));
      default:
        throw new Error(`memoryDatabase: unsupported query operator ${operator}`);
    }
  });
}

function applyUpdate(doc: Doc, update: Update, inserting: boolean): void {
  for (const [operator, fields] of Object.entries(update)) {
    if (!fields) continue;
    for (const [path, value] of Object.entries(fields)) {
      switch (operator) {
        case "$set":
          writePath(doc, path, clone(value));
          break;
        case "$setOnInsert":
          if (inserting) writePath(doc, path, clone(value));
          break;
        case "$unset":
          writePath(doc, path, undefined);
          break;
        case "$inc":
          writePath(doc, path, ((readPath(doc, path) as number | undefined) ?? 0) + (value as number));
          break;
        case "$push":
          writePath(doc, path, [...((readPath(doc, path) as unknown[] | undefined) ?? []), clone(value)]);
          break;
        default:
          throw new Error(`memoryDatabase: unsupported update operator ${operator}`);
      }
    }
  }
}

/** The plain `field: value` conditions of a filter: what an upsert seeds its new document with. */
function equalityFields(filter: Filter): Doc {
  return Object.fromEntries(
    Object.entries(filter).filter(([key, condition]) => !key.startsWith("$") && !isOperatorObject(condition))
  );
}

function readPath(doc: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => {
    if (Array.isArray(value)) return value.map((item) => (item as Doc)?.[key]);
    return (value as Doc | undefined)?.[key];
  }, doc);
}

function writePath(doc: Doc, path: string, value: unknown): void {
  const keys = path.split(".");
  if (keys.some((key) => key.startsWith("$"))) throw new Error(`memoryDatabase: unsupported positional path ${path}`);
  const parent = keys.slice(0, -1).reduce<Doc>((node, key) => {
    node[key] ??= {};
    return node[key] as Doc;
  }, doc);
  const last = keys[keys.length - 1];
  if (value === undefined) delete parent[last];
  else parent[last] = value;
}

function isOperatorObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Date) &&
    !(value instanceof ObjectId) &&
    !Array.isArray(value) &&
    Object.keys(value).some((key) => key.startsWith("$"))
  );
}

function equals(value: unknown, expected: unknown): boolean {
  if (Array.isArray(value) && !Array.isArray(expected)) return value.some((item) => equals(item, expected));
  if (value instanceof ObjectId || expected instanceof ObjectId) {
    return String(value) === String(expected);
  }
  if (value instanceof Date && expected instanceof Date) return value.getTime() === expected.getTime();
  return value === expected;
}

function compare(a: unknown, b: unknown): number {
  const toComparable = (value: unknown) => (value instanceof Date ? value.getTime() : (value as number));
  return toComparable(a) - toComparable(b);
}

/** A deep copy that keeps ObjectIds and Dates intact, like documents read back from MongoDB. */
function clone<T>(value: T): T {
  if (value instanceof ObjectId) return value;
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (Array.isArray(value)) return value.map(clone) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)])) as T;
  }
  return value;
}
