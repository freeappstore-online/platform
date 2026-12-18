import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { assertCompleteCoverage, fixtureName, selectCases } from './curated-speech-plan.mjs';

const readFixture = async (name) =>
  JSON.parse(await readFile(new URL(`./${name}`, import.meta.url), 'utf8'));
const curated = await readFixture('curated-speech-repair.json');
const rapunzel = await readFixture('rapunzel-speech-repair.json');

test('default and legacy English repair selection keep their original fixture and filter', () => {
  assert.equal(fixtureName('curated'), 'curated-speech-repair.json');
  assert.equal(fixtureName('english-repairs'), 'curated-speech-repair.json');
  for (const lang of ['en', 'zh']) {
    assert.deepEqual(
      selectCases(curated, lang),
      curated.cases.filter((item) => item.language === lang),
    );
  }
  const selected = selectCases(curated, 'en', 'english-repairs');
  assert(selected.length > 0);
  assert(selected.length < selectCases(curated, 'en').length);
  assert(
    selected.every((item) =>
      /\b(?:entreated|imputations|plowlands|dainties|skilfully)\b|\bshoemaker['’]s\b|[—–‐‑…]/u.test(
        item.text,
      ),
    ),
  );
  assert.throws(() => selectCases(curated, 'zh', 'english-repairs'), /English only/);
});

test('targeted scope selects only the twelve audited Mandarin groups with replacement provenance', () => {
  assert.equal(fixtureName('rapunzel-zh-repairs'), 'rapunzel-speech-repair.json');
  const selected = selectCases(rapunzel, 'zh', 'rapunzel-zh-repairs');
  assert.deepEqual(
    selected.map((item) => item.index + 1),
    [3, 6, 8, 11, 17, 20, 24, 28, 29, 37, 45, 48],
  );
  assert(selected.every((item) => item.voice === 'zm_yunxi' && item.language === 'zh'));
  assert.equal(rapunzel.sourceAudit.commit, '34912ce95fc8fd941166a56f4cc303dfd8326d11');
  assert(selected.find((item) => item.index === 7).text.includes('她回答：“唉，'));
  assert.throws(() => selectCases(rapunzel, 'en', 'rapunzel-zh-repairs'), /Mandarin only/);
  assert.throws(() => selectCases(curated, 'zh', 'rapunzel-zh-repairs'));
  assert.throws(() => fixtureName('typo'), /Unknown render scope/);
});

test('targeted fixture rejects changed text, wrong language, missing groups and duplicate identities', () => {
  for (const mutate of [
    (x) => {
      x.cases[0].text += ' changed';
    },
    (x) => {
      x.cases[0].language = 'en';
    },
    (x) => {
      x.cases.pop();
    },
    (x) => {
      x.cases[1].key = x.cases[0].key;
    },
  ]) {
    const changed = structuredClone(rapunzel);
    mutate(changed);
    assert.throws(() => selectCases(changed, 'zh', 'rapunzel-zh-repairs'));
  }
});

test('complete coverage rejects skipped, failed, missing, duplicate or unrelated render receipts', () => {
  const selected = selectCases(rapunzel, 'zh', 'rapunzel-zh-repairs');
  const rendered = selected.map((item) => ({ key: item.key, status: 'rendered' }));
  assert.doesNotThrow(() => assertCompleteCoverage(selected, rendered));
  assert.throws(() => assertCompleteCoverage(selected, rendered.slice(1)));
  for (const status of ['skipped', 'failed']) {
    const changed = structuredClone(rendered);
    changed[0].status = status;
    assert.throws(() => assertCompleteCoverage(selected, changed), /Not rendered/);
  }
  const duplicate = structuredClone(rendered);
  duplicate[1].key = duplicate[0].key;
  assert.throws(() => assertCompleteCoverage(selected, duplicate), /Duplicate/);
  const unrelated = structuredClone(rendered);
  unrelated[0].key = 'other';
  assert.throws(() => assertCompleteCoverage(selected, unrelated), /Not rendered/);
});
