'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyDocument, DOC_TYPES, VISION_MIMES } = require('../lib/classify-document');

function fakeClient(response) {
    const calls = [];
    return {
        calls,
        messages: {
            create: async (params) => {
                calls.push(params);
                return response;
            },
        },
    };
}

test('DOC_TYPES and VISION_MIMES are exported', () => {
    assert.deepEqual(DOC_TYPES, ['Photo', 'Plan', 'Receipt', 'Permit', 'Other']);
    assert.ok(VISION_MIMES.has('application/pdf'));
    assert.ok(VISION_MIMES.has('image/jpeg'));
    assert.ok(!VISION_MIMES.has('application/msword'));
});

test('classifyDocument sends an image block plus schema and parses the reply', async () => {
    const raw = {
        doc_type: 'Receipt',
        receipt: { vendor: 'Lowes', purchase_date: null, subtotal: null, tax: null, total: 10, line_items: [] },
    };
    const client = fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(raw) }] });

    const out = await classifyDocument({ data: 'aGVsbG8=', mime: 'image/jpeg', filename: 'IMG_1234.jpg', client });

    assert.deepEqual(out, raw);
    assert.equal(client.calls.length, 1);
    const params = client.calls[0];
    assert.equal(params.model, 'claude-opus-5');
    assert.equal(params.output_config.format.type, 'json_schema');
    const fileBlock = params.messages[0].content[0];
    assert.equal(fileBlock.type, 'image');
    assert.equal(fileBlock.source.media_type, 'image/jpeg');
    assert.equal(fileBlock.source.data, 'aGVsbG8=');
    const textBlock = params.messages[0].content[1];
    assert.ok(textBlock.text.includes('IMG_1234.jpg'));
});

test('classifyDocument sends a document block for PDFs', async () => {
    const client = fakeClient({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"doc_type":"Plan","receipt":null}' }],
    });
    const out = await classifyDocument({ data: 'aGVsbG8=', mime: 'application/pdf', filename: 'floor.pdf', client });
    assert.equal(out.doc_type, 'Plan');
    assert.equal(out.receipt, null);
    const fileBlock = client.calls[0].messages[0].content[0];
    assert.equal(fileBlock.type, 'document');
    assert.equal(fileBlock.source.media_type, 'application/pdf');
});

test('classifyDocument throws on refusal', async () => {
    const client = fakeClient({ stop_reason: 'refusal', content: [] });
    await assert.rejects(
        () => classifyDocument({ data: 'x', mime: 'image/png', filename: 'x.png', client }),
        /classification_refused/
    );
});
