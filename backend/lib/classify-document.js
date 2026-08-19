'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const { ITEM_CATEGORIES } = require('./receipts');

// What a workspace file can be filed under.
const DOC_TYPES = ['Photo', 'Plan', 'Receipt', 'Permit', 'Other'];

// MIME types the vision model can read. Anything else gets a rule-based
// fallback in the process endpoint and never reaches the model.
const VISION_MIMES = new Set([
    'application/pdf', 'image/jpeg', 'image/png', 'image/gif', 'image/webp',
]);

const nullable = (type) => ({ anyOf: [{ type }, { type: 'null' }] });

const RECEIPT_FIELDS = {
    type: 'object',
    additionalProperties: false,
    properties: {
        vendor: nullable('string'),
        purchase_date: nullable('string'),
        subtotal: nullable('number'),
        tax: nullable('number'),
        total: nullable('number'),
        line_items: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    description: { type: 'string' },
                    quantity: nullable('number'),
                    unit_price: nullable('number'),
                    amount: { type: 'number' },
                    category: { type: 'string', enum: ITEM_CATEGORIES },
                },
                required: ['description', 'quantity', 'unit_price', 'amount', 'category'],
            },
        },
    },
    required: ['vendor', 'purchase_date', 'subtotal', 'tax', 'total', 'line_items'],
};

const CLASSIFY_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        doc_type: { type: 'string', enum: DOC_TYPES },
        receipt: { anyOf: [RECEIPT_FIELDS, { type: 'null' }] },
    },
    required: ['doc_type', 'receipt'],
};

function buildPrompt(filename) {
    return `This file (name: ${filename}) was uploaded to a home-repair project workspace shared by a contractor and a homeowner.

First classify it as one doc_type:
- Photo: a photo of the job site, damage, progress, or finished work.
- Plan: a drawing, blueprint, floor plan, sketch, or design document.
- Receipt: a purchase receipt or an invoice showing items and amounts paid.
- Permit: a government permit, inspection card, or license.
- Other: anything else (contracts, letters, unreadable files).

If and only if doc_type is Receipt, also fill in the receipt object:
- Amounts are in dollars as plain numbers, no currency symbols.
- purchase_date is the date printed on it, formatted YYYY-MM-DD when readable, otherwise as printed.
- Put every purchased line item in line_items with its printed amount. Do not put subtotal, tax, or total rows in line_items; report those in the top-level fields instead.
- Pick the closest category for each item: ${ITEM_CATEGORIES.join(', ')}.

If doc_type is not Receipt, set receipt to null.`;
}

let defaultClient = null;

// data: base64 string (no newlines). mime: file MIME type. filename: original
// name (context for the model). client: optional injected Anthropic client.
async function classifyDocument({ data, mime, filename, client }) {
    const anthropic = client || (defaultClient ||= new Anthropic());

    const fileBlock = mime === 'application/pdf'
        ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
        : { type: 'image', source: { type: 'base64', media_type: mime, data } };

    const response = await anthropic.messages.create({
        model: 'claude-opus-5',
        max_tokens: 16000,
        output_config: { format: { type: 'json_schema', schema: CLASSIFY_SCHEMA } },
        messages: [{ role: 'user', content: [fileBlock, { type: 'text', text: buildPrompt(filename) }] }],
    });

    if (response.stop_reason === 'refusal') throw new Error('classification_refused');
    const textBlock = response.content.find(b => b.type === 'text');
    if (!textBlock) throw new Error('empty_model_response');
    return JSON.parse(textBlock.text);
}

module.exports = { classifyDocument, DOC_TYPES, VISION_MIMES, CLASSIFY_SCHEMA };
