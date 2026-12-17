/**
 * The narrow slice of Firestore the repository layer uses.
 *
 * Declared structurally rather than imported from firebase-admin so the
 * tenant isolation tests can run with a fake and no network, no emulator and
 * no credential. firebase-admin's real types satisfy these.
 */

export interface DocumentSnapshotLike<T> {
  readonly id: string;
  readonly exists: boolean;
  data(): T | undefined;
}

export interface QuerySnapshotLike<T> {
  readonly docs: ReadonlyArray<DocumentSnapshotLike<T>>;
}

export interface QueryLike<T> {
  where(field: string, op: '==', value: unknown): QueryLike<T>;
  limit(count: number): QueryLike<T>;
  get(): Promise<QuerySnapshotLike<T>>;
}

export interface DocumentReferenceLike<T> {
  readonly id: string;
  get(): Promise<DocumentSnapshotLike<T>>;
  set(data: T): Promise<unknown>;
  update(data: Partial<T>): Promise<unknown>;
  delete(): Promise<unknown>;
}

export interface CollectionReferenceLike<T> extends QueryLike<T> {
  doc(id?: string): DocumentReferenceLike<T>;
  add(data: T): Promise<DocumentReferenceLike<T>>;
}

export interface FirestoreLike {
  collection<T>(path: string): CollectionReferenceLike<T>;
}
