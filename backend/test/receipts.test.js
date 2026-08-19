'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeExtraction, consolidateReceipts } = require('../lib/receipts');

test('normalizeExtraction rejects non-receipts', () => {
    assert.throws(() => normalizeExtraction({ is_receipt: false, line_items: [] }), /not_a_receipt/);
    assert.throws(() => normalizeExtraction(null), /empty_extraction/);
});

test('normalizeExtraction converts dollars to integer cents', () => {
    const out = normalizeExtraction({
        is_receipt: true,
        vendor: '  Lowes  ',
        purchase_date: '2026-08-10',
        subtotal: 100.10,
        tax: 7.01,
        total: 107.11,
        line_items: [
            { description: '2x4 lumber', quantity: 10, unit_price: 5.005, amount: 50.05, category: 'Materials' },
            { description: 'Dump fee', quantity: null, unit_price: null, amount: 50.05, category: 'Disposal' },
        ],
    });
    assert.equal(out.vendor, 'Lowes');
    assert.equal(out.purchase_date, '2026-08-10');
    assert.equal(out.currency, 'USD');
    assert.equal(out.subtotal_cents, 10010);
    assert.equal(out.tax_cents, 701);
    assert.equal(out.total_cents, 10711);
    assert.equal(out.line_items.length, 2);
    assert.equal(out.line_items[0].amount_cents, 5005);
    assert.equal(out.line_items[0].unit_price_cents, 501);
    assert.equal(out.line_items[1].quantity, null);
    assert.equal(out.line_items[1].category, 'Disposal');
});

test('normalizeExtraction fills missing total from line item sum', () => {
    const out = normalizeExtraction({
        is_receipt: true, vendor: null, purchase_date: null,
        subtotal: null, tax: null, total: null,
        line_items: [
            { description: 'Paint', quantity: 2, unit_price: 30, amount: 60, category: 'Materials' },
            { description: 'Brushes', quantity: null, unit_price: null, amount: 12.5, category: 'Materials' },
        ],
    });
    assert.equal(out.total_cents, 7250);
    assert.equal(out.vendor, null);
});

test('normalizeExtraction re-adds tax when total is missing', () => {
    // A contractor edit sends total: null so the receipt total follows the
    // edited items. Tax still has to land in that total, or the bill shows
    // items + tax that do not add up to the stated total.
    const out = normalizeExtraction({
        is_receipt: true, vendor: 'Lowes', purchase_date: null,
        subtotal: null, tax: 4.20, total: null,
        line_items: [
            { description: 'Lumber', quantity: 10, unit_price: 6, amount: 60, category: 'Materials' },
            { description: 'Haul away', quantity: null, unit_price: null, amount: 10, category: 'Disposal' },
        ],
    });
    assert.equal(out.tax_cents, 420);
    assert.equal(out.total_cents, 7420);
});

test('normalizeExtraction drops invalid items and unknown categories fall back to Other', () => {
    const out = normalizeExtraction({
        is_receipt: true, vendor: 'X', purchase_date: null,
        subtotal: null, tax: null, total: 20,
        line_items: [
            { description: '', amount: 5, category: 'Materials' },
            { description: 'Valid', quantity: 1, unit_price: 20, amount: 20, category: 'Snacks' },
            { description: 'Negative', quantity: 1, unit_price: -3, amount: -3, category: 'Materials' },
        ],
    });
    assert.equal(out.line_items.length, 1);
    assert.equal(out.line_items[0].category, 'Other');
});

test('normalizeExtraction throws when no usable line items remain', () => {
    assert.throws(() => normalizeExtraction({
        is_receipt: true, vendor: 'X', purchase_date: null,
        subtotal: null, tax: null, total: 20, line_items: [],
    }), /no_line_items/);
});

test('consolidateReceipts groups by category and sorts by amount', () => {
    const receipts = [
        { document_id: 'doc1', data: {
            vendor: 'Lowes', purchase_date: '2026-08-10', currency: 'USD',
            subtotal_cents: 6000, tax_cents: 420, total_cents: 6420,
            line_items: [
                { description: 'Lumber', quantity: 10, unit_price_cents: 500, amount_cents: 5000, category: 'Materials' },
                { description: 'Screws', quantity: null, unit_price_cents: null, amount_cents: 1000, category: 'Materials' },
            ],
        } },
        { document_id: 'doc2', data: {
            vendor: 'City of Spartanburg', purchase_date: null, currency: 'USD',
            subtotal_cents: null, tax_cents: null, total_cents: 15000,
            line_items: [
                { description: 'Building permit', quantity: null, unit_price_cents: null, amount_cents: 15000, category: 'Permits & fees' },
            ],
        } },
    ];
    const out = consolidateReceipts(receipts);
    assert.equal(out.receipt_count, 2);
    assert.equal(out.items_subtotal_cents, 21000);
    assert.equal(out.tax_total_cents, 420);
    assert.equal(out.grand_total_cents, 21420);
    assert.equal(out.categories.length, 2);
    assert.equal(out.categories[0].category, 'Permits & fees');
    assert.equal(out.categories[0].amount_cents, 15000);
    assert.equal(out.categories[1].category, 'Materials');
    assert.equal(out.categories[1].items[0].description, 'Lumber');
    assert.equal(out.categories[1].items[0].vendor, 'Lowes');
    assert.equal(out.categories[1].items[0].document_id, 'doc1');
});

test('consolidateReceipts handles empty input', () => {
    const out = consolidateReceipts([]);
    assert.equal(out.receipt_count, 0);
    assert.equal(out.grand_total_cents, 0);
    assert.deepEqual(out.categories, []);
});
