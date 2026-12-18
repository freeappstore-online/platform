import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const RAPUNZEL_REPAIR_GROUPS = [3, 6, 8, 11, 17, 20, 24, 28, 29, 37, 45, 48];

export function fixtureName(scope) {
  assert(
    ['curated', 'english-repairs', 'rapunzel-zh-repairs'].includes(scope),
    'Unknown render scope',
  );
  return scope === 'rapunzel-zh-repairs'
    ? 'rapunzel-speech-repair.json'
    : 'curated-speech-repair.json';
}

export function selectCases(fixture, language, scope = 'curated') {
  fixtureName(scope);
  assert(['en', 'zh'].includes(language), 'Unsupported repair language');
  const targeted = scope === 'rapunzel-zh-repairs';
  if (targeted) {
    assert.equal(language, 'zh', 'Rapunzel repair is Mandarin only');
    assert.equal(fixture.scope, scope);
    assert.match(fixture.sourceAudit.sha256, /^[a-f0-9]{64}$/);
    assert.equal(fixture.cases.length, 12, 'Expected exactly twelve audited replacements');
    assert.deepEqual(
      fixture.cases.map((item) => item.index + 1),
      RAPUNZEL_REPAIR_GROUPS,
    );
  }
  if (scope === 'english-repairs') assert.equal(language, 'en', 'Legacy repairs are English only');
  const needsRepair = (text) =>
    /\b(?:entreated|imputations|plowlands|dainties|skilfully)\b|\bshoemaker['’]s\b|[—–‐‑…]/u.test(
      text,
    );
  const cases = fixture.cases.filter(
    (item) => item.language === language && (scope !== 'english-repairs' || needsRepair(item.text)),
  );
  assert(cases.length > 0, 'No selected repair cases');
  assert.equal(new Set(cases.map((item) => item.key)).size, cases.length, 'Duplicate repair keys');
  for (const item of cases) {
    assert.equal(item.model, 'kokoro');
    assert.equal(item.modelVersion, 'v1.0');
    assert.equal(item.voice, language === 'en' ? 'af_heart' : 'zm_yunxi');
    assert.equal(item.speed, 1);
    assert.equal(item.id, `${language}:${item.key}`);
    assert.equal(
      item.key,
      `s1-${createHash('sha256').update(item.text.normalize('NFC').trim()).digest('hex')}`,
    );
    if (targeted) {
      assert.equal(item.workId, 'classic-grimm-rapunzel-07a1c29f');
      assert.match(item.replaces.sha256, /^[a-f0-9]{64}$/);
      assert.match(item.replaces.jobId, /^[a-f0-9]{64}$/);
      assert.equal(item.language, 'zh');
    }
  }
  if (targeted) assert.equal(cases.length, 12);
  return cases;
}

export function assertCompleteCoverage(expected, results) {
  assert.equal(results.length, expected.length, 'Incomplete render receipt');
  assert.equal(
    new Set(results.map((item) => item.key)).size,
    expected.length,
    'Duplicate render receipt',
  );
  for (const item of expected) {
    assert.equal(
      results.find((result) => result.key === item.key)?.status,
      'rendered',
      `Not rendered: ${item.key}`,
    );
  }
}
