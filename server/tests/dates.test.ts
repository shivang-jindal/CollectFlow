import { describe, expect, it } from 'vitest';

import { resolveSendTime } from '@collectflow/shared';

const QUIET_NIGHT = { start: '22:00', end: '07:00' } as const;
const QUIET_WORK = { start: '09:00', end: '17:00' } as const;

describe('resolveSendTime', () => {
  it('sends immediately when now is outside quiet hours', () => {
    const now = new Date('2026-03-10T12:00:00.000Z');
    const result = resolveSendTime(now, '2026-03-09', 'UTC', QUIET_NIGHT.start, QUIET_NIGHT.end);
    expect(result).toEqual(now);
  });

  it('defers a past-due reminder that would land inside quiet hours', () => {
    // 23:00 UTC is inside 22:00-07:00, so it waits for 07:00 the next day.
    const now = new Date('2026-03-10T23:00:00.000Z');
    const result = resolveSendTime(now, '2026-03-09', 'UTC', QUIET_NIGHT.start, QUIET_NIGHT.end);
    expect(result.toISOString()).toBe('2026-03-11T07:00:00.000Z');
  });

  it('defers a future target that lands inside quiet hours', () => {
    const now = new Date('2026-03-10T08:00:00.000Z');
    const result = resolveSendTime(now, '2026-03-12', 'UTC', QUIET_WORK.start, QUIET_WORK.end);
    // Target is 09:00 UTC - the first minute of quiet hours - so it moves to 17:00.
    expect(result.toISOString()).toBe('2026-03-12T17:00:00.000Z');
  });

  it('keeps a future target outside quiet hours exactly', () => {
    const now = new Date('2026-03-10T12:00:00.000Z');
    const result = resolveSendTime(now, '2026-03-12', 'UTC', QUIET_NIGHT.start, QUIET_NIGHT.end);
    expect(result.toISOString()).toBe('2026-03-12T09:00:00.000Z');
  });

  it('applies quiet hours in the organization timezone, not UTC', () => {
    // 10:00 UTC is 12:00 in Europe/Berlin (CET) - inside a 09:00-17:00 quiet window.
    const now = new Date('2026-01-15T10:00:00.000Z');
    const result = resolveSendTime(now, '2026-01-14', 'Europe/Berlin', QUIET_WORK.start, QUIET_WORK.end);
    // Deferred to 17:00 local = 16:00 UTC.
    expect(result.toISOString()).toBe('2026-01-15T16:00:00.000Z');
  });
});
