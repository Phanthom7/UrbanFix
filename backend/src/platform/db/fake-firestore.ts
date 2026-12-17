/**
 * An in-memory FirestoreLike, for tests only.
 *
 * It exists so tenant isolation can be tested as logic rather than as
 * infrastructure. A cross-tenant read either throws or it does not, and that
 * question does not need an emulator to answer.
 *
 * It is deliberately shallow: equality filters and limit, which is all the
 * repository base uses.
 */

import type {
  CollectionReferenceLike,
  DocumentReferenceLike,
  DocumentSnapshotLike,
  FirestoreLike,
  QueryLike,
  QuerySnapshotLike,
} from './types';

interface Filter {
  field: string;
  value: unknown;
}

export class FakeFirestore implements FirestoreLike {
  private readonly store = new Map<string, Map<string, Record<string, unknown>>>();
  private counter = 0;

  /** Place a document directly, bypassing the repository. Test setup only. */
  seed(collection: string, id: string, data: Record<string, unknown>): void {
    this.documents(collection).set(id, { ...data });
  }

  raw(collection: string, id: string): Record<string, unknown> | undefined {
    const found = this.documents(collection).get(id);
    return found === undefined ? undefined : { ...found };
  }

  ids(collection: string): string[] {
    return [...this.documents(collection).keys()];
  }

  private documents(collection: string): Map<string, Record<string, unknown>> {
    const existing = this.store.get(collection);
    if (existing !== undefined) return existing;
    const created = new Map<string, Record<string, unknown>>();
    this.store.set(collection, created);
    return created;
  }

  collection<T>(path: string): CollectionReferenceLike<T> {
    return this.buildCollection<T>(path, []);
  }

  private buildCollection<T>(path: string, filters: Filter[]): CollectionReferenceLike<T> {
    const documents = this.documents(path);
    const self = this;

    const query = this.buildQuery<T>(path, filters, undefined);

    return {
      ...query,
      doc(id?: string): DocumentReferenceLike<T> {
        const key = id ?? `fake-${String(++self.counter)}`;
        return {
          id: key,
          async get(): Promise<DocumentSnapshotLike<T>> {
            const data = documents.get(key);
            return {
              id: key,
              exists: data !== undefined,
              data: () => (data === undefined ? undefined : ({ ...data } as T)),
            };
          },
          async set(data: T) {
            documents.set(key, { ...(data as Record<string, unknown>) });
            return undefined;
          },
          async update(patch: Partial<T>) {
            const current = documents.get(key);
            if (current === undefined) throw new Error(`no such document ${path}/${key}`);
            documents.set(key, { ...current, ...(patch as Record<string, unknown>) });
            return undefined;
          },
          async delete() {
            documents.delete(key);
            return undefined;
          },
        };
      },
      async add(data: T): Promise<DocumentReferenceLike<T>> {
        const key = `fake-${String(++self.counter)}`;
        documents.set(key, { ...(data as Record<string, unknown>) });
        return self.buildCollection<T>(path, []).doc(key);
      },
    };
  }

  private buildQuery<T>(path: string, filters: Filter[], limitTo: number | undefined): QueryLike<T> {
    const self = this;
    return {
      where(field: string, _op: '==', value: unknown): QueryLike<T> {
        return self.buildQuery<T>(path, [...filters, { field, value }], limitTo);
      },
      limit(count: number): QueryLike<T> {
        return self.buildQuery<T>(path, filters, count);
      },
      async get(): Promise<QuerySnapshotLike<T>> {
        const matches: Array<DocumentSnapshotLike<T>> = [];
        for (const [id, data] of self.documents(path)) {
          const passes = filters.every((filter) => data[filter.field] === filter.value);
          if (!passes) continue;
          matches.push({
            id,
            exists: true,
            data: () => ({ ...data }) as T,
          });
          if (limitTo !== undefined && matches.length >= limitTo) break;
        }
        return { docs: matches };
      },
    };
  }
}
