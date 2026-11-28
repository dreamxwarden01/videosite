import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueueMotion } from './materialQueueMotion.js';

function nodeFixture() {
  let resolve, reject;
  const animation = { finished: new Promise((yes, no) => { resolve = yes; reject = no; }), cancel() { reject(Error('cancelled')); } };
  return { node: { animate: () => animation }, resolve, reject };
}
test('interrupted animations clean their outgoing visual once, even when cancellation settles later', async () => {
  const f = nodeFixture(), motion = createQueueMotion(() => false); let cleanups = 0;
  motion.animate(f.node, [], 180, () => cleanups++);
  const settled = motion.settled(); motion.stop(); motion.stop(); await settled;
  assert.equal(cleanups, 1);
});
test('normal completion cleans finished fill effects once and leaves no pending animation job', async () => {
  const f = nodeFixture(), motion = createQueueMotion(() => false); let cleanups = 0;
  motion.animate(f.node, [], 120, () => cleanups++); const settled = motion.settled(); f.resolve(); await settled; await Promise.resolve();
  motion.stop(); assert.equal(cleanups, 1);
});
test('reduced motion uses the same cleanup without starting or waiting for an animation', async () => {
  const motion = createQueueMotion(() => true); let cleanups = 0;
  motion.animate({ animate: () => assert.fail('motion disabled') }, [], 180, () => cleanups++);
  await motion.settled(); assert.equal(cleanups, 1);
});
