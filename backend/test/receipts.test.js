'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeExtraction } = require('../lib/receipts');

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
