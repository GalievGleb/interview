import assert from 'node:assert/strict';
import { calendarWallDate, calendarDateKey, calendarWallTimeToInstant, normalizeCalendarTimeZone } from './calendarTimeZone';

assert.equal(calendarDateKey(new Date('2026-09-28T02:00:00Z'), 'America/Los_Angeles'), '2026-09-27');
assert.equal(calendarWallDate(new Date('2026-09-28T03:00:00Z'), 'Asia/Krasnoyarsk').toISOString(), '2026-09-28T10:00:00.000Z');
for (const [wall, zone, expected] of [
  ['2026-09-28T10:00', 'Europe/Moscow', '2026-09-28T07:00:00.000Z'],
  ['2026-09-28T23:00', 'America/Los_Angeles', '2026-09-29T06:00:00.000Z'],
  ['2026-11-01T01:30', 'America/New_York', '2026-11-01T05:30:00.000Z'],
  ['2026-10-04T02:15', 'Australia/Lord_Howe', undefined],
  ['2026-03-08T02:30', 'America/New_York', undefined],
  ['2026-02-31T10:00', 'Europe/Moscow', undefined],
] as const) assert.equal(calendarWallTimeToInstant(wall, zone)?.toISOString(), expected, `${wall} ${zone}`);
assert.equal(normalizeCalendarTimeZone('Not/AZone'), Intl.DateTimeFormat().resolvedOptions().timeZone);
assert.equal(calendarWallTimeToInstant('2026-09-28T10:00')?.getHours(), 10);
console.log('calendar timezone: 10 assertions passed');
