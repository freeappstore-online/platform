import { test } from 'node:test';
import assert from 'node:assert/strict';
import listingDates from '../lib/listing-dates.cjs';

const { lastUpdated } = listingDates;

test('app updates use the latest changelog commit and normalize timestamp offsets', () => {
  assert.equal(lastUpdated({
    commits: [{ commit: { author: { date: '2026-12-14T12:00:00+11:00' } } }],
    meta: { pushed_at: '2026-12-15T00:00:00Z', created_at: '2026-10-01T00:00:00Z' },
  }), '2026-12-14T01:00:00.000Z');
});

test('missing or malformed commit dates fall back to repository push, then creation, then no date', () => {
  const meta = { pushed_at: '2026-12-13T00:00:00Z', created_at: '2026-10-01T00:00:00Z' };
  assert.equal(lastUpdated({ meta }), '2026-12-13T00:00:00.000Z');
  assert.equal(lastUpdated({ commits: [{ commit: { author: { date: 'invalid' } } }], meta }), '2026-12-13T00:00:00.000Z');
  assert.equal(lastUpdated({ meta: { ...meta, pushed_at: 'invalid' } }), '2026-10-01T00:00:00.000Z');
  assert.equal(lastUpdated({ meta: { created_at: 'invalid' } }), null);
  assert.equal(lastUpdated(), null);
});
