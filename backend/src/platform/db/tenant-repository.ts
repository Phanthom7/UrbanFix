/**
 * The tenant repository base.
 *
 * Tenant isolation is not a rule that handlers remember. It is a constructor
 * argument. A repository cannot exist without a business_id, every read it
 * performs is filtered by that id, and every write stamps it. A handler that
 * wants to read across businesses has to go around this class, and the lint
 * rule in eslint.config.mjs makes that visible in review: `db.collection(`
 * is only legal inside a *.repository.ts file.
 *
 * The Firestore Admin SDK bypasses security rules entirely, so the server is
 * the only guard. That is why the guard lives in a type rather than a habit.
 */

import { notFound, tenantViolation, validation } from '../errors';
import type {
  CollectionReferenceLike,
  DocumentSnapshotLike,
  FirestoreLike,
  QueryLike,
} from './types';

/** Every stored record carries the business that owns it. */
export interface TenantRecord {
  business_id: string;
}

export interface Stored<T> {
  readonly id: string;
  readonly data: T;
}

export abstract class TenantRepository<T extends TenantRecord> {
  protected readonly db: FirestoreLike;
  protected readonly businessId: string;

  /** The Firestore collection this repository owns, e.g. 'receipts'. */
  protected abstract readonly collectionName: string;

  constructor(db: FirestoreLike, businessId: string) {
    if (typeof businessId !== 'string' || businessId.trim() === '') {
      // Not a validation error the user caused. A repository without a tenant
      // is a programming error and must never reach a query.
      throw validation(
        'TenantRepository constructed without a business_id',
        'Something went wrong on our end.',
        { collection: 'unknown' },
      );
    }
    this.db = db;
    this.businessId = businessId;
  }

  /**
   * The only place this layer names a collection. Always pre-filtered by
   * business_id, so a subclass cannot accidentally start from an unscoped
   * query.
   */
  protected scoped(): QueryLike<T> {
    return this.collection().where('business_id', '==', this.businessId);
  }

  protected collection(): CollectionReferenceLike<T> {
    return this.db.collection<T>(this.collectionName);
  }

  /**
   * Read one record by id. Firestore cannot filter a direct document read by
   * a field, so the tenant check happens after the read and before the value
   * is returned. A document belonging to another business is treated as a
   * tenant violation, which answers 404, not as a normal miss.
   */
  async findById(id: string): Promise<Stored<T> | null> {
    const snapshot = await this.collection().doc(id).get();
    if (!snapshot.exists) return null;

    const data = snapshot.data();
    if (data === undefined) return null;

    if (data.business_id !== this.businessId) {
      throw tenantViolation(`${this.collectionName}/${id} belongs to another business`, {
        collection: this.collectionName,
        document_id: id,
        principal_business_id: this.businessId,
        resource_business_id: data.business_id,
      });
    }

    return { id: snapshot.id, data };
  }

  /** Same as findById but throws when absent, for callers that require it. */
  async requireById(id: string): Promise<Stored<T>> {
    const found = await this.findById(id);
    if (found === null) {
      throw notFound(`${this.collectionName}/${id} not found`, {
        collection: this.collectionName,
        document_id: id,
      });
    }
    return found;
  }

  /** Every record of this collection owned by this business. */
  async listAll(): Promise<ReadonlyArray<Stored<T>>> {
    const snapshot = await this.scoped().get();
    return snapshot.docs.map(toStored).filter(isPresent);
  }

  /** One equality filter, still scoped to the business. */
  async listWhere(field: Exclude<keyof T & string, 'business_id'>, value: unknown): Promise<ReadonlyArray<Stored<T>>> {
    const snapshot = await this.scoped().where(field, '==', value).get();
    return snapshot.docs.map(toStored).filter(isPresent);
  }

  /**
   * Create a record. business_id is stamped here and any value the caller
   * passed for it is overwritten, so a payload cannot carry a record into
   * another tenant.
   */
  async create(data: Omit<T, 'business_id'> & Partial<Pick<T, 'business_id'>>): Promise<string> {
    const stamped = { ...data, business_id: this.businessId } as unknown as T;
    const ref = await this.collection().add(stamped);
    return ref.id;
  }

  /**
   * Update a record after confirming it belongs to this business.
   * business_id is stripped from the patch: a record never changes tenant.
   */
  async update(id: string, patch: Partial<Omit<T, 'business_id'>>): Promise<void> {
    await this.requireById(id);
    const { business_id: _ignored, ...safe } = patch as Partial<T>;
    void _ignored;
    await this.collection().doc(id).update(safe as Partial<T>);
  }

  async delete(id: string): Promise<void> {
    await this.requireById(id);
    await this.collection().doc(id).delete();
  }
}

function toStored<T extends TenantRecord>(snapshot: DocumentSnapshotLike<T>): Stored<T> | null {
  const data = snapshot.data();
  return data === undefined ? null : { id: snapshot.id, data };
}

function isPresent<V>(value: V | null): value is V {
  return value !== null;
}
