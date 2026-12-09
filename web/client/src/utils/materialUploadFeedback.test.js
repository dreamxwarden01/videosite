import test from 'node:test';
import assert from 'node:assert/strict';
import { materialModuleError, materialUploadFinished, revealInvalidMaterial } from './materialUploadFeedback.js';
import { validMaterialModule } from './materialUploadDraft.js';

test('module errors start at Upload, follow row identity and do not spread to newly added files', () => {
  const a = { id: 'a', moduleNumber: '' }, b = { id: 'b', moduleNumber: '' };
  assert.equal(materialModuleError(a, new Set(), validMaterialModule), false);
  const submitted = new Set(['a']);
  assert.equal(materialModuleError(a, submitted, validMaterialModule), true);
  assert.equal(materialModuleError(b, submitted, validMaterialModule), false);
  assert.equal(materialModuleError({ ...a, moduleNumber: '3' }, submitted, validMaterialModule), false);
  assert.equal(materialModuleError({ ...a, moduleNumber: '\n' }, submitted, validMaterialModule), true);
  assert.deepEqual([b, a].map(row => materialModuleError(row, submitted, validMaterialModule)), [false, true]);
});

test('auto-close requires confirmed full success after the final request settles', () => {
  const counts = { total: 3, done: 3 }, batch = { busy: false, uncertain: false, canClose: true };
  assert.equal(materialUploadFinished('success', batch, counts), true);
  for (const patch of [{ busy: true }, { uncertain: true }, { canClose: false }]) {
    assert.equal(materialUploadFinished('success', { ...batch, ...patch }, counts), false);
  }
  for (const phase of ['stage', 'preparing', 'upload', 'cancelling', 'settled']) {
    assert.equal(materialUploadFinished(phase, batch, counts), false);
  }
  assert.equal(materialUploadFinished('success', batch, { total: 3, done: 2 }), false);
  assert.equal(materialUploadFinished('success', batch, { total: 0, done: 0 }), false);
});

function viewport(fieldTops, { scrollTop = 250, clientTop = 0 } = {}) {
  const calls = [];
  const rect = top => ({ top, bottom: top + 28, height: 28, left: 40, right: 110 });
  const fields = fieldTops.map(top => ({
    getBoundingClientRect: () => rect(top),
    closest: () => ({ getBoundingClientRect: () => ({ ...rect(top - 10), height: 52 }) }),
  }));
  return { calls, body: {
    querySelectorAll: selector => { assert.equal(selector, 'input[aria-invalid="true"]'); return fields; },
    getBoundingClientRect: () => ({ top: 100, bottom: 302, left: 20, right: 400 }),
    clientTop, clientHeight: 200, scrollHeight: 1200, scrollTop,
    scrollTo: options => calls.push(options),
  } };
}

test('an invalid field already in view prevents a jump to an earlier hidden error', () => {
  const { body, calls } = viewport([-100, 170]);
  assert.equal(revealInvalidMaterial(body), false);
  assert.deepEqual(calls, []);
});
test('partially visible error fields count as visible; exact viewport edges do not', () => {
  for (const top of [73, 299]) {
    const { body, calls } = viewport([top]);
    assert.equal(revealInvalidMaterial(body), false); assert.equal(calls.length, 0);
  }
  for (const top of [72, 300]) {
    const { body, calls } = viewport([top]);
    assert.equal(revealInvalidMaterial(body), true); assert.equal(calls.length, 1);
  }
});
test('hidden errors scroll only the modal smoothly and account for its current scroll position', () => {
  const { body, calls } = viewport([500, 700], { scrollTop: 250, clientTop: 2 });
  assert.equal(revealInvalidMaterial(body), true);
  assert.deepEqual(calls, [{ top: 564, behavior: 'smooth' }]);
});
test('reduced motion is instant and scrolling stays inside the modal bounds', () => {
  const low = viewport([-500], { scrollTop: 0 });
  revealInvalidMaterial(low.body, { reducedMotion: true });
  assert.deepEqual(low.calls, [{ top: 0, behavior: 'auto' }]);
  const high = viewport([2000], { scrollTop: 0 });
  revealInvalidMaterial(high.body);
  assert.deepEqual(high.calls, [{ top: 1000, behavior: 'smooth' }]);
});
test('there is no scrolling without a mounted modal or marked error fields', () => {
  assert.equal(revealInvalidMaterial(null), false);
  const { body, calls } = viewport([]);
  assert.equal(revealInvalidMaterial(body), false); assert.equal(calls.length, 0);
});
