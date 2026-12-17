import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isAppError } from '../errors';
import { FakeFirestore } from './fake-firestore';
import { TenantRepository, type TenantRecord } from './tenant-repository';

interface Receipt extends TenantRecord {
  vendor: string;
  total_cents: number;
}

class ReceiptRepository extends TenantRepository<Receipt> {
  protected readonly collectionName = 'receipts';
}

const ACME = 'business-acme';
const RIVAL = 'business-rival';

function withTwoBusinesses(): { db: FakeFirestore; acme: ReceiptRepository } {
  const db = new FakeFirestore();
  db.seed('receipts', 'acme-1', { business_id: ACME, vendor: 'Lowes', total_cents: 5000 });
  db.seed('receipts', 'acme-2', { business_id: ACME, vendor: 'Home Depot', total_cents: 2500 });
  db.seed('receipts', 'rival-1', { business_id: RIVAL, vendor: 'Ferguson', total_cents: 9900 });
  return { db, acme: new ReceiptRepository(db, ACME) };
}

describe('TenantRepository construction', () => {
  it('cannot be constructed without a business_id', () => {
    const db = new FakeFirestore();
    assert.throws(() => new ReceiptRepository(db, ''), (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.kind, 'validation');
      return true;
    });
    assert.throws(() => new ReceiptRepository(db, '   '));
    // @ts-expect-error the constructor refuses a missing tenant at compile time too
    assert.throws(() => new ReceiptRepository(db));
  });
});

describe('TenantRepository cross-tenant reads', () => {
  it('reads its own document', async () => {
    const { acme } = withTwoBusinesses();
    const found = await acme.requireById('acme-1');
    assert.equal(found.data.vendor, 'Lowes');
  });

  it('refuses a document owned by another business', async () => {
    const { acme } = withTwoBusinesses();
    await assert.rejects(
      () => acme.findById('rival-1'),
      (error: unknown) => {
        assert.ok(isAppError(error));
        assert.equal(error.kind, 'tenant_violation');
        // 404, not 403: the status must not confirm that the id exists.
        assert.equal(error.status, 404);
        return true;
      },
    );
  });

  it('returns null for an id that exists nowhere, without throwing', async () => {
    const { acme } = withTwoBusinesses();
    assert.equal(await acme.findById('no-such-id'), null);
  });

  it('lists only its own documents', async () => {
    const { acme } = withTwoBusinesses();
    const all = await acme.listAll();
    assert.deepEqual(all.map((row) => row.id).sort(), ['acme-1', 'acme-2']);
  });

  it('keeps a filtered list scoped to the business', async () => {
    const { db } = withTwoBusinesses();
    db.seed('receipts', 'rival-2', { business_id: RIVAL, vendor: 'Lowes', total_cents: 100 });
    const acme = new ReceiptRepository(db, ACME);
    const lowes = await acme.listWhere('vendor', 'Lowes');
    assert.deepEqual(lowes.map((row) => row.id), ['acme-1']);
  });
});

describe('TenantRepository cross-tenant writes', () => {
  it('stamps its own business_id and overwrites one supplied by the caller', async () => {
    const { db, acme } = withTwoBusinesses();
    const id = await acme.create({
      vendor: 'Sherwin Williams',
      total_cents: 7200,
      business_id: RIVAL,
    });
    assert.equal(db.raw('receipts', id)?.['business_id'], ACME);
  });

  it('refuses to update a document owned by another business', async () => {
    const { db, acme } = withTwoBusinesses();
    await assert.rejects(() => acme.update('rival-1', { total_cents: 1 }), (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.kind, 'tenant_violation');
      return true;
    });
    assert.equal(db.raw('receipts', 'rival-1')?.['total_cents'], 9900);
  });

  it('refuses to delete a document owned by another business', async () => {
    const { db, acme } = withTwoBusinesses();
    await assert.rejects(() => acme.delete('rival-1'));
    assert.ok(db.ids('receipts').includes('rival-1'));
  });

  it('never lets an update move a record into another business', async () => {
    const { db, acme } = withTwoBusinesses();
    await acme.update('acme-1', { business_id: RIVAL, vendor: 'Lowes' } as Partial<Receipt>);
    assert.equal(db.raw('receipts', 'acme-1')?.['business_id'], ACME);
  });
});
