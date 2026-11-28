import test from 'node:test';
import assert from 'node:assert/strict';
import { appendMaterialFiles, validMaterialModule, moveMaterialRow, setMaterialReadyOrder,
  materialUploadCounts, materialUploadProgress } from './materialUploadDraft.js';

const file = (name, changes = {}) => ({ name, size: 100, type: 'application/pdf', lastModified: 10, ...changes });
function options(extra = {}) { let next = 0; return { moduleNumber: '3', maxBytes: 100 * 1024 * 1024,
  isBlocked: name => /\.(mp4|mkv|ts)$/i.test(name), makeId: () => `id-${next++}`, ...extra }; }

test('staging preserves browser order and appends without reallocating existing item identity', () => {
  const o = options(), first = appendMaterialFiles([], [file('C.pdf'), file('A.pdf')], o);
  const second = appendMaterialFiles(first.rows, [file('B.pdf')], o);
  assert.deepEqual(second.rows.map(row => row.file.name), ['C.pdf', 'A.pdf', 'B.pdf']);
  assert.equal(second.rows[0], first.rows[0]); assert.equal(second.rows[1], first.rows[1]);
  assert.deepEqual(second.rows.map(row => row.id), ['id-0', 'id-1', 'id-2']);
});
test('duplicate metadata is counted and does not consume capacity or allocate an ID', () => {
  const o = options(), a = file('A.pdf');
  const first = appendMaterialFiles([], [a, a], o);
  const next = appendMaterialFiles(first.rows, [a, file('B.pdf')], o);
  assert.equal(first.duplicates, 1); assert.equal(next.duplicates, 1);
  assert.equal(next.rows[1].id, 'id-1');
});
test('the fiftieth file is accepted but an overflowing addition is rejected atomically', () => {
  const o = options(), files = Array.from({ length: 49 }, (_, i) => file(`${i}.pdf`));
  const first = appendMaterialFiles([], files, o);
  const rejected = appendMaterialFiles(first.rows, [file('next.pdf'), file('overflow.pdf')], o);
  assert.equal(rejected.overflow, true); assert.equal(rejected.rows, first.rows); assert.equal(rejected.added, 0);
  const accepted = appendMaterialFiles(first.rows, [file('next.pdf')], o);
  assert.equal(accepted.rows.length, 50); assert.equal(accepted.rows[49].id, 'id-49');
});
test('invalid files are visible as skipped rows and cannot inherit module metadata', () => {
  const result = appendMaterialFiles([], [file('empty.pdf', { size: 0 }), file('.env'), file('file'),
    file('unsafe/name.pdf'), file('too-big.pdf', { size: 100 * 1024 * 1024 + 1 }), file('VIDEO.MP4'), file('valid.pdf')], options());
  assert.ok(result.rows.slice(0, -1).every(row => row.blocked && row.moduleNumber === ''));
  assert.equal(result.rows.at(-1).blocked, null); assert.equal(result.rows.at(-1).moduleNumber, '3');
});
test('reordering keeps each File, module value and stable ID together; invalid permutations are refused', () => {
  const rows = appendMaterialFiles([], [file('A.pdf'), file('B.pdf'), file('movie.mp4')], options()).rows;
  rows[1].moduleNumber = '8';
  const moved = moveMaterialRow(rows, rows[1].id, 0);
  assert.equal(moved[0], rows[1]); assert.equal(moved[0].moduleNumber, '8');
  assert.equal(moved[2], rows[2]);
  assert.equal(setMaterialReadyOrder(rows, [rows[0].id, rows[0].id]), rows);
  assert.equal(setMaterialReadyOrder(rows, ['missing', rows[0].id]), rows);
  assert.equal(moveMaterialRow(rows, rows[2].id, 0), rows);
});
test('module validation matches the twenty-character boundary and rejects empty/control input', () => {
  assert.equal(validMaterialModule(' '.repeat(5)), false);
  assert.equal(validMaterialModule('章节'.repeat(10)), true);
  assert.equal(validMaterialModule('x'.repeat(21)), false);
  assert.equal(validMaterialModule('3\n4'), false);
  assert.equal(validMaterialModule(' 03 '), true);
});
test('checking is not completed/cancelled, and progress never fabricates saved files', () => {
  const rows = appendMaterialFiles([], [file('A.pdf'), file('B.pdf'), file('C.pdf')], options()).rows;
  rows[0].status = 'done'; rows[1].status = 'checking'; rows[1].pct = 100; rows[2].status = 'cancelled';
  assert.deepEqual(materialUploadCounts(rows), { total: 3, done: 1, error: 0, cancelled: 1, active: 1, queued: 0, checking: 1 });
  assert.equal(materialUploadProgress(rows), 67);
});
