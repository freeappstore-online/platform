import { describe, expect, it } from 'vitest';
import {
  activityLabel,
  activityPayload,
  preparingActivity,
  readActivity,
  readSearchResult,
  safeActivityQuery,
} from './agent-activity.js';

describe('bounded search activity', () => {
  const search = { id: 's1', name: 'search_files', input: { pattern: 'PageHeader' } };
  const result = {
    matchCount: 15,
    fileCount: 2,
    references: [{ path: 'web/src/App.tsx', line: 8 }],
    referencesLimited: true,
  };

  it('preserves the safe query through preparation, execution and a counted result', () => {
    expect(preparingActivity('s1', 'search_files', '{"pattern":"PageHeader",')).toMatchObject({
      query: 'PageHeader',
      phase: 'preparing',
    });
    expect(preparingActivity('s1', 'search_files', '{"pattern":"PageHe')).not.toHaveProperty(
      'query',
    );
    for (const phase of ['queued', 'running', 'failed'] as const) {
      const activity = readActivity({ ...search, phase })!;
      expect(activityLabel(activity)).toContain('PageHeader');
      expect(activityLabel(activity)).not.toContain('15 matches');
    }
    const completed = readActivity({ ...search, phase: 'completed', searchResult: result })!;
    expect(activityLabel(completed)).toBe(
      'Searched project files for “PageHeader” — 15 matches in 2 files',
    );
    expect(readActivity(activityPayload(completed))).toEqual(completed);
  });

  it('distinguishes zero results from missing historical observations', () => {
    const zero = readActivity({
      ...search,
      phase: 'completed',
      searchResult: { matchCount: 0, fileCount: 0, references: [] },
    })!;
    expect(activityLabel(zero)).toContain('0 matches in 0 files');
    const legacy = readActivity({ id: 'old', name: 'search_files', phase: 'completed' })!;
    expect(activityLabel(legacy)).toContain('result details unavailable');
    expect(legacy.searchResult).toBeUndefined();
    expect(
      readActivity({ ...search, phase: 'failed', searchResult: result })!.searchResult,
    ).toBeUndefined();
  });

  it('hides sensitive/source-sized queries instead of partially exposing them', () => {
    for (const pattern of [
      'sk-abcdefghijklmnop',
      'Bearer private-value',
      'api_key = private-value',
      'password:abc',
      `AIza${'a'.repeat(30)}`,
      'a'.repeat(161),
      'header\nbody',
      '.env',
      'config/credentials.json',
    ]) {
      expect(safeActivityQuery(pattern)).toBeUndefined();
      const activity = readActivity({ ...search, input: { pattern }, phase: 'completed' })!;
      expect(activity.queryRedacted).toBe(true);
      expect(JSON.stringify(activityPayload(activity))).not.toContain(pattern);
      expect(activityLabel(activity)).toContain('query hidden');
    }
    expect(safeActivityQuery('api_key')).toBe('api_key');
    expect(safeActivityQuery('<PageHeader>')).toBe('<PageHeader>');
  });

  it('validates counts and exposes at most ten safe file/line references without snippets', () => {
    const references = Array.from({ length: 20 }, (_, i) => ({
      path: `web/src/file${i}.tsx`,
      line: i + 1,
      snippet: 'PRIVATE SOURCE',
    }));
    const parsed = readSearchResult({ matchCount: 20, fileCount: 20, references })!;
    expect(parsed.references).toHaveLength(10);
    expect(parsed.referencesLimited).toBe(true);
    expect(JSON.stringify(parsed)).not.toContain('PRIVATE SOURCE');
    const hidden = readSearchResult({
      matchCount: 5,
      fileCount: 5,
      references: [
        { path: '.env', line: 1 },
        { path: 'web/credentials.json', line: 1 },
        { path: 'id_rsa', line: 1 },
        { path: '../secret', line: 1 },
        { path: 'web/src/App.tsx', line: 4 },
      ],
    })!;
    expect(hidden.references).toEqual([{ path: 'web/src/App.tsx', line: 4 }]);
    for (const invalid of [
      { matchCount: -1, fileCount: 0, references: [] },
      { matchCount: 2, fileCount: 3, references: [] },
      { matchCount: 1, fileCount: 0, references: [] },
      { matchCount: '2', fileCount: 1, references: [] },
      { matchCount: Number.NaN, fileCount: 0, references: [] },
    ])
      expect(readSearchResult(invalid)).toBeUndefined();
  });
});
