import assert from 'node:assert/strict';

/** Remote sampling may cross an hourly storage sample; never retain without a bound. */
export function runtimeRetentionMinutes(value = '10') {
  const minutes = Number(value);
  assert(Number.isInteger(minutes) && minutes >= 10 && minutes <= 75, 'Invalid canary retention');
  return minutes;
}

export function retentionWaitMs(report, now = Date.now()) {
  const retention = report?.retainedForMeasurement;
  assert(report?.remote && report.functional?.finishedAt, 'Completed hosted canary required');
  assert(retention && !report.error, 'Canary was not retained for measurement');
  const minutes = runtimeRetentionMinutes(retention.minutes);
  const closedAt = Date.parse(retention.clientsClosedAt);
  const until = Date.parse(retention.until);
  assert(
    Number.isFinite(closedAt) && until === closedAt + minutes * 60_000 && closedAt <= now,
    'Invalid canary retention deadline',
  );
  return Math.max(0, until - now);
}
