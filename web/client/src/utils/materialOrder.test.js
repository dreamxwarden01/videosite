import test from 'node:test';
import assert from 'node:assert/strict';
import { sortMaterials } from './materialOrder.js';
const row = (name, index, overrides = {}) => ({ filename: name, module_number: '3', batch_id: '12', item_index: index, material_id: index + 1, created_at: '2026-11-28T12:00:00Z', ...overrides });
const names = rows => rows.map(r => r.filename);
test('C can finish before large B while its reserved position remains after B in both views', () => {
  const a = row('A', 0, { material_id: 31 });
  const c = row('C', 2, { material_id: 32 });
  const b = row('B', 1, { material_id: 39, created_at: '2026-11-28T13:00:00Z' });
  for (const dir of ['asc', 'desc']) {
    assert.deepEqual(names(sortMaterials([c, a], { dir })), ['A', 'C']);
    assert.deepEqual(names(sortMaterials([c, b, a], { dir })), ['A', 'B', 'C']);
  }
});
test('equal timestamps and item indexes across batches stay distinct, even beyond Number precision', () => {
  const old = row('old A', 0, { batch_id: '9007199254740992' });
  const b = row('new B', 1, { batch_id: '9007199254740993' });
  const a = row('new A', 0, { batch_id: '9007199254740993' });
  assert.deepEqual(names(sortMaterials([old, b, a], { dir: 'desc' })), ['new A', 'new B', 'old A']);
});
test('module direction never reverses a submitted batch; missing modules remain last', () => {
  const rows = [row('4B', 1, { module_number: '4' }), row('3A', 0), row('4A', 0, { module_number: '4' }), row('none', 0, { module_number: null })];
  assert.deepEqual(names(sortMaterials(rows, { dir: 'asc' })), ['3A', '4A', '4B', 'none']);
  assert.deepEqual(names(sortMaterials(rows, { dir: 'desc' })), ['4A', '4B', '3A', 'none']);
});
test('legacy attachments interleave with batches using the selected date direction', () => {
  const rows = [row('legacy later', 0, { batch_id: null, item_index: null, created_at: '2026-11-01T11:00:00Z' }), row('new', 0), row('legacy early', 0, { batch_id: null, item_index: null, created_at: '2026-11-01T10:00:00Z' })];
  assert.deepEqual(names(sortMaterials(rows, { dir: 'desc' })), ['new', 'legacy later', 'legacy early']);
  assert.deepEqual(names(sortMaterials(rows, { dir: 'asc' })), ['legacy early', 'legacy later', 'new']);
});
test('explicit name/date sorting remains available and sorting never mutates the received array', () => {
  const rows = [row('Z', 0), row('A', 1, { created_at: '2026-11-28T13:00:00Z' })];
  assert.deepEqual(names(sortMaterials(rows, { field: 'name' })), ['A', 'Z']);
  assert.deepEqual(names(sortMaterials(rows, { field: 'date', dir: 'desc' })), ['Z', 'A']);
  assert.deepEqual(names(rows), ['Z', 'A']);
});

test('date sorting preserves reserved order with authoritative batch dates and completion skew', () => {
  const rows = [row('C', 2), row('B', 1, { created_at: '2026-12-01T00:00:00Z' }), row('A', 0)];
  for (const item of rows) item.batch_created_at = '2026-11-28T12:00:00Z';
  for (const field of ['default', 'date']) for (const dir of ['asc', 'desc']) {
    assert.deepEqual(names(sortMaterials(rows, { field, dir })), ['A', 'B', 'C']);
  }
});
test('batch ID only resolves equal dates, while legacy rows occupy their actual date', () => {
  const rows = [
    row('old higher ID', 0, { batch_id: '30', created_at: '2026-11-01T00:00:00Z' }),
    row('recent B', 1, { batch_id: '20', created_at: '2026-11-03T00:00:00Z' }),
    row('legacy between', 0, { batch_id: null, created_at: '2026-11-02T00:00:00Z' }),
    row('recent A', 0, { batch_id: '20', created_at: '2026-11-03T00:00:00Z' }),
  ];
  assert.deepEqual(names(sortMaterials(rows, { dir: 'desc' })), ['recent A', 'recent B', 'legacy between', 'old higher ID']);
  assert.deepEqual(names(sortMaterials(rows, { dir: 'asc' })), ['old higher ID', 'legacy between', 'recent A', 'recent B']);
});
test('old DTO fallback keeps a batch contiguous across every input permutation', () => {
  const rows = [row('A', 0), row('B', 1, { created_at: '2026-11-29T00:00:00Z' }),
    row('other', 0, { batch_id: '13', created_at: '2026-11-28T18:00:00Z' })];
  for (const input of [rows, [rows[2], rows[1], rows[0]], [rows[1], rows[0], rows[2]]]) {
    assert.deepEqual(names(sortMaterials(input, { field: 'date', dir: 'desc' })), ['other', 'A', 'B']);
  }
});
