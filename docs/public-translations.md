# Public translations and human audio

Open [Library → Translations](https://freeappstore.online/app/translations) without
signing in. The Library navigation combines this view with the existing public
[Audio collection](https://freeappstore.online/app/audio-library).

The imported snapshot contains 2,470 direct Tatoeba translation pairs: 970 English–
Mandarin pairs and 300 each for English–Spanish, French, German, Russian and
Japanese. The API can reverse each direct pair. These are imported examples,
not coverage of the whole Tatoeba corpus or a general translation service.

Recordings are human speech. Some Tatoeba pairs have licensed recordings; a small
number of Mandarin pronunciations are matched from Wikimedia Commons. Each text
and recording retains its own source credit and license. Text and audio have
independent rights. Unlicensed, non-commercial and share-alike audio is excluded
from this first import. Empty audio arrays mean that no eligible recording was
imported, not that audio exists for every translated text.

Every imported pair is **Not yet reviewed** by FreeAppStore. A direct upstream
translation link and a reusable license do not establish translation accuracy.
The Tatoeba API supplies the current sentence owner; that name is recorded for
attribution with the original sentence page, rather than asserted to be a
verified original author. Speakers are identified separately.

## Browse from an app

```ts
const response = await fetch(
  'https://api.freeappstore.online/v1/translations?sourceLang=eng&targetLang=cmn&hasAudio=yes&limit=50',
);
if (!response.ok) throw new Error(`Translation library: ${response.status}`);
const page = await response.json();
// page.items: source/target text, source IDs, credits, licenses, and audio arrays.
// Keep filters unchanged and pass page.nextCursor to read the next page.
```

`GET /v1/translations` accepts:

- `sourceLang`, `targetLang`: optional three-letter ISO 639-3 codes such as `eng`,
  `cmn`, `spa`, `fra`, `deu`, `rus`, `jpn`. Languages must differ when both are set.
- `sourceScript`, `targetScript`: optional ISO 15924 script codes such as `Hans`
  or `Hant`. Entries without the requested script are excluded.
- `q`: literal substring search across either text, case insensitive; up to
  1,000 characters. Browsing search is separate from exact app lookup.
- `hasAudio`: `all` (default) or `yes` (at least one side has eligible audio).
- `source`: `all`, `tatoeba` or `human` for community translations. The schema also supports
  a future `fleurs` adapter; no FLEURS records are included in the first snapshot.
- `cursor`: the previous `nextCursor`; `limit`: default 50, maximum 100.
- `edition`, `passage`: optional together; restrict results to that exact
  contributed source edition and passage. Imported records carry no such binding
  and are excluded when these filters are supplied.

The response is `{ items, nextCursor, matchingTotal, counts, languages, sources,
importedAt }`. Totals count current original pairs, independently of filters and
display direction. `counts.sourceAudio`/`targetAudio` count pairs with audio on
that side in their original direction; `audioPairs` counts pairs with
audio on both sides. `matchingTotal` counts current filter matches before paging.
`counts.importedTotal` and `counts.contributedTotal` distinguish provenance;
`importedAt` remains the timestamp of the imported snapshot.

Each item contains `id`, `source`, `sourceText`, `targetText`, `sourceLang`,
`targetLang`, optional scripts, source IDs/URLs, separate `sourceAttribution` and
`targetAttribution`, `sourceAudio`, `targetAudio`, `review`, and `importedAt`.
Each recording has `id`, `url`, `speaker`, `license`, `attributionUrl`, and optional
source/provenance fields. Preserve these credits when presenting or downloading
recordings. Original audio stays with its provider; FreeAppStore serves the
imported metadata. Audio availability can change at the provider.

`GET /v1/translations/:id` refreshes one pair. Optional language/script parameters
select its orientation. Unknown, withdrawn or superseded IDs return 404. Reads
are public and rate limited (429 with `Retry-After`). Dynamic library reads use
`Cache-Control: no-store` so withdrawn contributions disappear on the next read.
Imported pairs can be reversed; contributed pairs retain their publication direction.

## Exact lookup

```ts
const response = await fetch('https://api.freeappstore.online/v1/translations/lookup', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    sourceLang: 'eng', targetLang: 'cmn', targetScript: 'Hans',
    texts: ['Good morning!', 'A phrase missing from the snapshot.'],
  }),
});
if (!response.ok) throw new Error(`Translation lookup: ${response.status}`);
const { results } = await response.json();
// [{ text, state: 'found' | 'missing', matches, total, more }]
```

Lookup requires both languages, accepts 1–100 nonempty texts of at most 10,000
characters each, and limits the full request body to 128,000 bytes. It normalizes
Unicode to NFC and trims the source text, preserving case, punctuation and
internal spacing. A result contains up to 20 exact direct-pair alternatives;
`total` and `more` disclose additional matches. Optional `source` and `hasAudio`
filters use the same values as browsing and apply before the 20-result limit;
`total` counts the filtered matches. Browse to page through them.

Lookup reads the imported snapshot and eligible published contributions, performs no upstream request, stores no submitted
text, and sends `Cache-Control: no-store`. A missing result is explicit: this API
does not submit an LLM or TTS generation job.

## Publish first, report problems afterward

Owner direction on 2026-12-17 replaces #1056's original pre-publication review
requirement. Human contributions publish immediately to the shared library as
`source: 'human'`, `review: 'unreviewed'`. Any app can reuse a published version;
there is no human approval step or claim that its language is correct. Shared
audio follows the same publish-first policy after technical validation.

Open **Translations → Open contributions**, sign in, supply the exact source and
your translation with edition/passage identifiers and separate credits/licences,
then explicitly consent and publish. Do not submit private text. Submissions
must be your own human-authored translations; model-generated contribution and
on-device translation execution remain future work in #1056 and its dependencies.
No translation model is downloaded or run by this page.

```ts
const response = await fetch('https://api.freeappstore.online/v1/translations/contributions', {
  method: 'POST',
  headers: { Authorization: `Bearer ${consoleSession}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    origin: 'human', publicConsent: true,
    sourceLang: 'eng', targetLang: 'cmn', sourceScript: 'Latn', targetScript: 'Hans',
    sourceText, targetText,
    edition: 'publisher:work:edition-fingerprint', passage: 'passage-001',
    sourceAttribution: { author: sourceAuthor, license: 'public-domain', url: sourceEditionUrl },
    targetAttribution: { author: translatorName, license: 'CC-BY-4.0', url: translatorCreditUrl },
  }),
});
if (!response.ok) throw new Error(`Publication failed: ${response.status}`);
const { item } = await response.json(); // immutable version, status: 'published'
```

Use a first-party console session; app-audience sessions and CI credentials cannot
submit contributions. Source text permits `public-domain`, `CC0-1.0` and
`CC-BY-4.0`; translation text permits `CC0-1.0` and `CC-BY-4.0`. Both credit names
and HTTPS URLs are required. Public consent is an attestation, not independent
verification of the contributor's rights. Imported pairs retain their original
licences rather than being relicensed under these options.

Text is NFC-normalized and trimmed, at most 10,000 characters per side. Edition
identifiers are at most 500 characters, passage identifiers 200, credit names 200,
and credit URLs 2,000. Common named/braced and printf placeholders must survive
unchanged. These are structure checks, not translation-quality checks.

For exact reuse of contributed text, include **both `edition` and `passage`** in
`POST /v1/translations/lookup`, together with the exact text, languages and optional
scripts. A plain lookup keeps its imported-only matching behaviour. Similar
titles, differing punctuation or editions, and fuzzy matches are not treated as
aligned translations. Browse exposes contributions without requiring an edition
filter so people can discover the identifiers and provenance.

`GET /v1/translations/contributions` lists your versions (platform admins see all),
with `limit` up to 100 and `nextCursor`. `GET …/contributions/:id` returns the exact
version and its latest 100 events to its contributor or an admin, with
`eventsTruncated` disclosing additional retained history. These authenticated
responses are never cached. Public entries expose attribution and provenance,
without contributor account identifiers or private report notes.

Publish a correction by sending a new contribution with `supersedes: oldVersionId`.
Only its author or a platform admin may replace a version; the exact source,
edition, passage and language/script identity must match. The replacement is
immediately public and the previous version becomes superseded. Identical repeat
submissions of the same currently published complete attributed payload return the existing version,
without transferring its ownership to the repeat submitter. A correction
cannot overwrite stored text or the audit history.

`POST …/contributions/:id/withdraw` takes `{ version: id, note }` from its author
or an admin and removes that version from current public results. Withdrawal
notes allow up to 1,000 characters. Changed/stale versions return 409. Previously
downloaded copies may remain elsewhere. Narration is requested separately for
the exact published translation text; withdrawing a translation does not delete
independently reusable speech from the audio library.

Use **Report a translation issue** on a contributed pair, or
`POST …/contributions/:id/report` with `{ version: id, note }`. Any signed-in
console user can report that exact version; notes allow 500 characters. Reports
do not automatically hide or alter translations. Platform admins see translation
and audio reports under **Library issue reports** in either library, then correct,
withdraw or dismiss as appropriate. Closing a report does not withdraw content.

This initial release bounds active contributions and stored versions per author
to 1,000, with an 8 MiB aggregate active payload budget; publication returns 409 at
capacity. Corrections can replace a current version within these active budgets.
It does not complete the model
pilot or the real licensed LinguaListen batch acceptance in #1056.

## Import and refresh

Implementation: `packages/backend/src/routes/translations.ts` and
`lib/public-translations.ts`. Data lives in `config/public-translations.json`;
`public-translations.meta.json` records request URLs, response hashes, source
counts, importer digest and attribution limitations. The adjacent license notice
keeps third-party material separate from the implementation's MIT license.

```sh
python3 scripts/import-public-translations.py --self-test
python3 scripts/import-public-translations.py --snapshot-dir /tmp/public-translations-snapshot
```

The importer has a bounded page budget, fetches metadata only, follows direct
translation links, excludes upstream unapproved/orphaned text, and applies an
explicit license allowlist. Reproduce a capture with `--offline`, the same
snapshot directory and the recorded `--imported-at` value. Commons enrichment
uses a pinned Sayback manifest, matching exact spoken text while ignoring only
terminal punctuation, NFC normalization and surrounding whitespace. Case is
preserved; recordings are labeled `source: 'commons'` and retain their original
recorded text, speaker, license and match rule.

The weekly **Refresh public translations** workflow runs the importer and tests,
commits the new snapshot directly to main, then dispatches the gated backend
deployment. It can also be run manually. Online imports fetch fresh metadata;
only `--offline` reuses captured responses. Failed imports, empty results and
results missing a configured language pair leave the prior catalog in service. The source remains a bounded sample, refreshed for upstream changes;
the workflow does not claim to mirror the complete upstream corpus.

Source documentation: [Tatoeba downloads](https://tatoeba.org/en/downloads),
[Tatoeba API](https://api.tatoeba.org/), and
[Lingua Libre licenses](https://commons.wikimedia.org/wiki/Help:Lingua_Libre/RecordWizard_manual/en).
