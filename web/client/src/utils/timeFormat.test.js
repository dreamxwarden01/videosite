import test from 'node:test';
import assert from 'node:assert/strict';
import { exactTime, fmtClock, fmtWatch, relTime } from './timeFormat.js';

function localTimeZone(t, zone) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
}

test('exact timestamps use the local date and the zone at the event instant', t => {
  localTimeZone(t, 'America/Los_Angeles');
  assert.equal(exactTime('2026-12-20T23:05:09.123Z'), '2026-12-20 03:05:09 PM PST');
  assert.equal(exactTime('2026-07-12T05:37:06Z'), '2026-07-11 10:37:06 PM PDT');
  assert.equal(exactTime('2026-01-01T07:59:59Z'), '2025-12-31 11:59:59 PM PST');
});

test('midnight, noon and single digits always use a padded 12-hour clock', t => {
  localTimeZone(t, 'UTC');
  assert.equal(exactTime('2026-01-02T00:00:00Z'), '2026-01-02 12:00:00 AM UTC');
  assert.equal(exactTime('2026-01-02T12:00:00Z'), '2026-01-02 12:00:00 PM UTC');
  assert.equal(exactTime('2026-01-02T01:02:03Z'), '2026-01-02 01:02:03 AM UTC');
  assert.equal(exactTime(0), '1970-01-01 12:00:00 AM UTC');
  for (const value of [null, undefined, '', 'invalid']) assert.equal(exactTime(value), '');
});

test('a supported fractional-offset zone keeps its local date and GMT label', t => {
  localTimeZone(t, 'Asia/Kathmandu');
  assert.equal(exactTime('2026-01-02T20:20:30Z'), '2026-01-03 02:05:30 AM GMT+5:45');
});

test('when Intl fails both the date and time fall back to UTC', t => {
  localTimeZone(t, 'Asia/Kathmandu');
  t.mock.method(Intl, 'DateTimeFormat', function unavailable() { throw new Error('no Intl'); });
  assert.equal(exactTime('2026-01-02T20:20:30Z'), '2026-01-02 08:20:30 PM UTC');
});

for (const timeZone of [undefined, '', 'Etc/Unknown', 'Invalid/Unsupported']) {
  test(`browser zone ${JSON.stringify(timeZone)} falls back to the UTC calendar day`, t => {
    localTimeZone(t, 'America/Los_Angeles');
    const native = Intl.DateTimeFormat;
    t.mock.method(Intl, 'DateTimeFormat', function withBrowserZone(locales, options) {
      if (options?.timeZone === undefined) return { resolvedOptions: () => ({ timeZone }) };
      return new native(locales, options);
    });
    assert.equal(exactTime('2026-01-01T00:01:02Z'), '2026-01-01 12:01:02 AM UTC');
  });
}

test('duration, playback position and relative time retain their existing formats', t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-01-02T00:01:00Z'));
  assert.equal(fmtClock(3723), '1:02:03');
  assert.equal(fmtWatch(3723), '1h 2m');
  assert.equal(relTime('2026-01-01T23:56:00Z'), '5 min ago');
});
