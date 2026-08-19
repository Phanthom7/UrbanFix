'use strict';

// Categories a receipt line item can land in. Shared by the extraction
// schema (enum), storage, and the workspace UI.
const ITEM_CATEGORIES = ['Materials', 'Labor', 'Equipment rental', 'Permits & fees', 'Disposal', 'Other'];

function toCents(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return Math.round(value * 100);
}

// Validates raw receipt data (dollars) and returns the canonical stored
// shape (integer cents). Used for both AI output and contractor edits.
function normalizeExtraction(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('empty_extraction');
    if (raw.is_receipt !== true) throw new Error('not_a_receipt');

    const items = (Array.isArray(raw.line_items) ? raw.line_items : [])
        .filter(it => it
            && typeof it.description === 'string' && it.description.trim()
            && typeof it.amount === 'number' && Number.isFinite(it.amount) && it.amount >= 0)
        .map(it => ({
            description: it.description.trim().slice(0, 200),
            quantity: (typeof it.quantity === 'number' && Number.isFinite(it.quantity) && it.quantity > 0)
                ? it.quantity : null,
            unit_price_cents: toCents(it.unit_price),
            amount_cents: toCents(it.amount),
            category: ITEM_CATEGORIES.includes(it.category) ? it.category : 'Other',
        }));

    if (!items.length) throw new Error('no_line_items');

    const itemSum = items.reduce((sum, it) => sum + it.amount_cents, 0);
    const tax = toCents(raw.tax);
    const total = toCents(raw.total);

    return {
        vendor: (typeof raw.vendor === 'string' && raw.vendor.trim())
            ? raw.vendor.trim().slice(0, 120) : null,
        purchase_date: (typeof raw.purchase_date === 'string' && raw.purchase_date.trim())
            ? raw.purchase_date.trim().slice(0, 40) : null,
        currency: 'USD',
        subtotal_cents: toCents(raw.subtotal),
        tax_cents: tax,
        // No stated total (contractor edits send null so the total follows the
        // edited items): rebuild it as items + tax, so a bill never shows an
        // items line and a tax line that don't add up to its own total.
        total_cents: total === null ? itemSum + (tax || 0) : total,
        line_items: items,
    };
}

// Aggregates normalized extractions into one itemized bill.
// receipts: [{ document_id, data }] where data is a normalizeExtraction result.
function consolidateReceipts(receipts) {
    const byCategory = new Map();
    let grandTotal = 0;
    let taxTotal = 0;

    for (const r of receipts) {
        grandTotal += r.data.total_cents;
        taxTotal += r.data.tax_cents || 0;
        for (const it of r.data.line_items) {
            if (!byCategory.has(it.category)) {
                byCategory.set(it.category, { category: it.category, amount_cents: 0, items: [] });
            }
            const bucket = byCategory.get(it.category);
            bucket.amount_cents += it.amount_cents;
            bucket.items.push({
                description: it.description,
                amount_cents: it.amount_cents,
                quantity: it.quantity,
                vendor: r.data.vendor,
                document_id: r.document_id,
            });
        }
    }

    const categories = [...byCategory.values()].sort((a, b) => b.amount_cents - a.amount_cents);
    for (const c of categories) c.items.sort((a, b) => b.amount_cents - a.amount_cents);

    return {
        receipt_count: receipts.length,
        items_subtotal_cents: categories.reduce((s, c) => s + c.amount_cents, 0),
        tax_total_cents: taxTotal,
        grand_total_cents: grandTotal,
        categories,
    };
}

module.exports = { ITEM_CATEGORIES, normalizeExtraction, consolidateReceipts };
