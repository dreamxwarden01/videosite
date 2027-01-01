import test from 'node:test';
import assert from 'node:assert/strict';
import { filterStudents, profileName } from './profileName.js';

test('missing handles expose only display names, never email or subject', () => {
  const unnamed = { username: null, display_name: 'Pat', email: 'pat@example.test', user_id: 'internal' };
  const empty = { ...unnamed, display_name: '', username: '   ' };
  const old = { display_name: '', username: 'Legacy' };
  assert.equal(profileName(unnamed), 'Pat');
  assert.equal(profileName(empty), 'User');
  assert.equal(profileName(old), 'Legacy');
  const students = [unnamed, empty, old];
  assert.equal(filterStudents(students, '  '), students);
  for (const text of ['User', 'null', 'undefined', '@', 'example', 'internal']) {
    assert.deepEqual(filterStudents(students, text), []);
  }
  assert.deepEqual(filterStudents(students, '  PAT  '), [unnamed]);
  assert.deepEqual(filterStudents(students, 'legacy'), [old]);
});
