import test from 'node:test';
import assert from 'node:assert/strict';
import { createCourseListRefresh, mergeCourseList, shouldRefreshCourseList } from './courseList.js';

const course = (id, extra = {}) => ({ course_id: id, course_code: `C${id}`, course_name: `Course ${id}`, module_label: 'week', video_count: 2, last_video_at: null, ...extra });
const response = courses => ({ ok: true, data: { courses } });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
function harness(initial = null) {
  let state = initial;
  let updates = 0;
  const requests = [];
  const refresh = createCourseListRefresh({
    request: () => { const pending = deferred(); requests.push(pending); return pending.promise; },
    update: next => { const value = next(state); if (value !== state) updates += 1; state = value; },
  });
  return { refresh, requests, state: () => state, updates: () => updates };
}

test('return from admin refreshes the rail even when returning to a course or watch URL', () => {
  for (const path of ['/', '/course/7', '/course/7/materials', '/course/7/watch/8']) {
    assert.equal(shouldRefreshCourseList('/admin/courses/7', path), true);
  }
  assert.equal(shouldRefreshCourseList(null, '/course/7'), true);
  assert.equal(shouldRefreshCourseList('/course/7', '/'), true);
});

test('ordinary navigation and unchanged locations do not refetch', () => {
  for (const [from, to] of [['/', '/'], ['/course/7', '/course/8'], ['/course/7', '/course/7/materials'], ['/course/7', '/admin/courses'], ['/admin/courses/7', '/admin/courses']]) {
    assert.equal(shouldRefreshCourseList(from, to), false);
  }
});

test('identical response preserves the exact array and row identities', () => {
  const prev = [course(1), course(2)];
  assert.equal(mergeCourseList(prev, structuredClone(prev)), prev);
  const empty = [];
  assert.equal(mergeCourseList(empty, []), empty);
});

test('inactive removal, addition and server reordering retain unaffected row objects', () => {
  const prev = [course(1), course(2), course(3)];
  const next = mergeCourseList(prev, [course(3), course(1), course(4)]);
  assert.deepEqual(next.map(row => row.course_id), [3, 1, 4]);
  assert.equal(next[0], prev[2]);
  assert.equal(next[1], prev[0]);
  const shorter = mergeCourseList(prev, [course(1), course(3)]);
  assert.equal(shorter[0], prev[0]);
  assert.equal(shorter[1], prev[2]);
});

test('changed display/course data replaces only that row', () => {
  const prev = [course(1), course(2)];
  for (const patch of [{ course_code: 'RENAMED' }, { course_name: 'New title' }, { module_label: 'lesson' }, { video_count: 3 }, { last_video_at: '2026-11-30T00:00:00Z' }]) {
    const next = mergeCourseList(prev, [course(1, patch), course(2)]);
    assert.notEqual(next[0], prev[0]);
    assert.equal(next[1], prev[1]);
  }
});

test('background refresh leaves current list intact and unchanged response is a no-op', async () => {
  const initial = [course(1), course(2)];
  const h = harness(initial);
  const pending = h.refresh.refresh();
  assert.equal(h.state(), initial);
  h.requests[0].resolve(response(structuredClone(initial)));
  await pending;
  assert.equal(h.state(), initial);
  assert.equal(h.updates(), 0);
});

test('a late pre-edit response cannot restore an inactive course removed by the latest request', async () => {
  const h = harness([course(1), course(2)]);
  const old = h.refresh.refresh();
  const fresh = h.refresh.refresh();
  h.requests[1].resolve(response([course(2)]));
  await fresh;
  const latest = h.state();
  h.requests[0].resolve(response([course(1), course(2)]));
  await old;
  assert.equal(h.state(), latest);
  assert.deepEqual(latest.map(row => row.course_id), [2]);
  assert.equal(h.updates(), 1);
});

test('network, HTTP and malformed refresh failures preserve a good list', async () => {
  const initial = [course(1)];
  const h = harness(initial);
  for (const result of [null, { ok: false, data: null }, { ok: true, data: { courses: {} } }]) {
    const pending = h.refresh.refresh();
    const req = h.requests.at(-1);
    if (result) req.resolve(result); else req.reject(new Error('offline'));
    await pending;
    assert.equal(h.state(), initial);
  }
  assert.equal(h.updates(), 0);
});

test('initial failure ends loading, and later successful empty list removes the final course', async () => {
  const h = harness();
  const first = h.refresh.refresh();
  h.requests[0].reject(new Error('offline'));
  await first;
  assert.deepEqual(h.state(), []);
  const loaded = h.refresh.refresh();
  h.requests[1].resolve(response([course(1)]));
  await loaded;
  const empty = h.refresh.refresh();
  assert.equal(h.state().length, 1);
  h.requests[2].resolve(response([]));
  await empty;
  assert.deepEqual(h.state(), []);
});

test('unmount/StrictMode cleanup invalidates pending work; restart allows a fresh initial load', async () => {
  const h = harness();
  const old = h.refresh.refresh();
  h.refresh.stop();
  await h.refresh.refresh();
  assert.equal(h.requests.length, 1);
  h.refresh.start();
  const fresh = h.refresh.refresh();
  h.requests[1].resolve(response([course(2)]));
  await fresh;
  h.requests[0].resolve(response([course(1)]));
  await old;
  assert.deepEqual(h.state().map(row => row.course_id), [2]);
});
