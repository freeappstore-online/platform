import { describe, expect, it } from 'vitest';
import { retentionWaitMs, runtimeRetentionMinutes } from './runtime/retention.mjs';

describe('bounded closed-canary metric retention', () => {
  const closedAt = Date.parse('2026-12-12T01:00:00Z');
  const report = {
    remote: true,
    functional: { finishedAt: '2026-12-12T00:59:59Z' },
    retainedForMeasurement: {
      minutes: 70,
      clientsClosedAt: new Date(closedAt).toISOString(),
      until: new Date(closedAt + 70 * 60_000).toISOString(),
    },
  };
  it('bounds inputs and refuses unbounded or invalid waits', () => {
    expect(runtimeRetentionMinutes()).toBe(10);
    expect(runtimeRetentionMinutes('70')).toBe(70);
    for (const invalid of ['9', '76', 'Infinity', 'NaN', '70.5', '', 'do-not-clean-up'])
      expect(() => runtimeRetentionMinutes(invalid)).toThrow('Invalid canary retention');
  });
  it('waits only until the original deadline, including on step retry', () => {
    expect(retentionWaitMs(report, closedAt + 10 * 60_000)).toBe(60 * 60_000);
    expect(retentionWaitMs(report, closedAt + 80 * 60_000)).toBe(0);
  });
  it('rejects incomplete workloads, missing retention and altered deadlines', () => {
    for (const invalid of [
      { ...report, remote: false },
      { ...report, functional: {} },
      { ...report, retainedForMeasurement: null },
      { ...report, error: 'workload_failed' },
      {
        ...report,
        retainedForMeasurement: { ...report.retainedForMeasurement, until: '2026-12-13T00:00:00Z' },
      },
    ])
      expect(() => retentionWaitMs(invalid, closedAt)).toThrow();
    expect(() => retentionWaitMs(report, closedAt - 1)).toThrow(
      'Invalid canary retention deadline',
    );
  });
});
