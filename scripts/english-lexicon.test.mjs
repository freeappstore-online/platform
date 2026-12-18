import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  convertCmudict,
  withCuratedEnglishForms,
  withSunbeamsPlural,
} from './prepare-english-lexicon.mjs';

test('converts CMU stress, diphthongs and affricates to the native Kokoro alphabet', () => {
  const result = convertCmudict(`bookshop B UH1 K SH AA2 P
atm EY1 T IY2 EH1 M
chopsticks CH AA1 P S T IH2 K S
vegetables V EH1 JH T AH0 B AH0 L Z
parents P EH1 R AH0 N T S
congratulations K AH0 N G R AE2 CH AH0 L EY1 SH AH0 N Z
bird B ER1 D
mother M AH1 DH ER0
house HH AW1 S
my M AY1
go G OW1
boy B OY1
bookshop(2) B UH0 K
`);
  for (const entry of [
    'atm || ˈ A t ˌ i ˈ ɛ m',
    'bookshop || b ˈ ʊ k ʃ ˌ ɑ p',
    'chopsticks || ʧ ˈ ɑ p s t ˌ ɪ k s',
    'vegetables || v ˈ ɛ ʤ t ə b ə l z',
    'parents || p ˈ ɛ ɹ ə n t s',
    'congratulations || k ə n ɡ ɹ ˌ æ ʧ ə l ˈ A ʃ ə n z',
    'bird || b ˈ ɜ ɹ d',
    'mother || m ˈ ʌ ð ə ɹ',
    'house || h ˈ W s',
    'my || m ˈ I',
    'go || ɡ ˈ O',
    'boy || b ˈ Y',
  ])
    assert(result.includes(`${entry}\n`), entry);
  assert(!result.includes('bookshop(2)'));
});

test('rejects unknown phones and empty entries rather than silently dropping speech', () => {
  assert.throws(() => convertCmudict('word QX1'), /Unsupported/);
  assert.throws(() => convertCmudict('word'), /no phones/);
  assert.throws(() => convertCmudict('word W\nword W'), /Duplicate/);
});

test('generates stable alphabetical output independent of source line ordering', () => {
  assert.equal(convertCmudict('z Z\na AH0'), convertCmudict('a AH0\nz Z'));
});

test('adds the regular voiced plural sunbeams from the pinned sunbeam phones', () => {
  const source = 'sunbeam S AH1 N B IY2 M\n';
  assert.match(withSunbeamsPlural(source), /sunbeams S AH1 N B IY2 M Z/);
  assert.equal(withSunbeamsPlural(withSunbeamsPlural(source)), withSunbeamsPlural(source));
  assert.throws(() => withSunbeamsPlural(''), /entry is missing/);
});

test('derives only the declared common inflections and spelling alias', () => {
  const source =
    'a AH0\nsunbeam S AH1 N B IY2 M\nentreating EH0 N T R IY1 T IH0 NG\nimputation IH2 M P Y AH0 T EY1 SH AH0 N\ndainty D EY1 N T IY0\nshoemaker SH UW1 M EY2 K ER0\nskillfully S K IH1 L F AH0 L IY0\nplow P L AW1\nland L AE1 N D\n';
  const result = withCuratedEnglishForms(source);
  assert.match(result, /fasarticlea AH0/);
  assert.match(result, /entreated EH0 N T R IY1 T IH0 D/);
  assert.match(result, /imputations IH2 M P Y AH0 T EY1 SH AH0 N Z/);
  assert.match(result, /dainties D EY1 N T IY0 Z/);
  assert.match(result, /shoemaker's SH UW1 M EY2 K ER0 Z/);
  assert.match(result, /skilfully S K IH1 L F AH0 L IY0/);
  assert.match(result, /plowlands P L AW1 L AE2 N D Z/);
  assert.equal(withCuratedEnglishForms(result), result);
  assert(!result.includes('qzx'));
  assert(convertCmudict(result).includes('entreated ||'));
});
