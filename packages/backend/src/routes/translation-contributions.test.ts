import { describe, expect, it } from 'vitest';
import { app } from '../index.js';
import { signSession } from '../lib/session.js';
import { hasSqlite, sqliteD1 } from '../lib/sqlite-d1.testutil.js';
import { contributionPayload, TRANSLATION_BYTE_CAPACITY } from './translation-contributions.js';

const KEY = 'a'.repeat(64);
const payload = () => ({
  origin: 'human',
  publicConsent: true,
  sourceText: 'The little bird sings.',
  targetText: '小鸟在歌唱。',
  sourceLang: 'eng',
  targetLang: 'cmn',
  sourceScript: 'Latn',
  targetScript: 'Hans',
  edition: 'https://example.org/birds/edition-1',
  passage: '1',
  sourceAttribution: {
    author: 'Original author',
    license: 'public-domain',
    url: 'https://example.org/birds/edition-1',
  },
  targetAttribution: {
    author: 'Translator',
    license: 'CC-BY-4.0',
    url: 'https://example.org/translator',
  },
});
function setup() {
  const { db, d1 } = sqliteD1();
  db.exec(
    `INSERT INTO users(id,github_id,github_login,created_at) VALUES ('author',1,'alice',0),('reader',2,'bob',0),('admin',3,'admin',0);`,
  );
  const env = { DB: d1, SESSION_SIGNING_KEY: KEY, ADMIN_USER_IDS: 'admin' };
  async function call(
    path: string,
    data?: unknown,
    user: string | null = 'author',
    aud = 'console',
    method?: string,
  ) {
    return app.request(
      `/v1/translations${path}`,
      {
        method: method ?? (data ? 'POST' : 'GET'),
        headers: {
          ...(user ? { Authorization: `Bearer ${await signSession(user, KEY, { aud })}` } : {}),
          'Content-Type': 'application/json',
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      },
      env,
    );
  }
  const submit = (data: unknown = payload(), user = 'author') => call('/contributions', data, user);
  const lookup = (extra: Record<string, unknown> = {}) =>
    call(
      '/lookup',
      {
        sourceLang: 'eng',
        targetLang: 'cmn',
        texts: [payload().sourceText],
        edition: payload().edition,
        passage: '1',
        ...extra,
      },
      null,
    );
  return { db, d1, env, call, submit, lookup };
}
describe('human contribution integrity', () => {
  it('requires explicit public opt-in, supported provenance and credits', () => {
    expect(() => contributionPayload({ ...payload(), publicConsent: false })).toThrow();
    expect(() => contributionPayload({ ...payload(), origin: 'model' })).toThrow();
    expect(() =>
      contributionPayload({
        ...payload(),
        sourceAttribution: { ...payload().sourceAttribution, license: 'unknown' },
      }),
    ).toThrow();
    expect(() =>
      contributionPayload({
        ...payload(),
        targetAttribution: { ...payload().targetAttribution, url: 'javascript:alert(1)' },
      }),
    ).toThrow();
  });
  it('rejects malformed Unicode and disallowed controls while preserving valid supplementary characters', () => {
    for (const sourceText of ['bad\ud800', 'bad\udc00', 'bad\u0000'])
      expect(() => contributionPayload({ ...payload(), sourceText })).toThrow();
    expect(contributionPayload({ ...payload(), sourceText: 'Hi 🌏\nWorld' }).sourceText).toBe(
      'Hi 🌏\nWorld',
    );
  });
  it('checks common placeholders separately from semantic translation quality', () => {
    expect(() =>
      contributionPayload({ ...payload(), sourceText: 'Hello {name}', targetText: '你好' }),
    ).toThrow('placeholders');
    expect(
      contributionPayload({ ...payload(), sourceText: 'Hello {name}', targetText: '你好{name}' })
        .targetText,
    ).toBe('你好{name}');
    expect(() =>
      contributionPayload({ ...payload(), sourceText: 'Hi %s %d', targetText: '%s' }),
    ).toThrow();
  });
});
describe.skipIf(!hasSqlite)('public human translation versions', () => {
  it('publishes immediately to a shared anonymous library with explicit unreviewed provenance', async () => {
    const s = setup();
    const response = await s.submit();
    expect(response.status).toBe(201);
    const { item } = (await response.json()) as any;
    expect(item).toMatchObject({ status: 'published', canWithdraw: true });
    expect(item.contentHash).toMatch(/^[0-9a-f]{64}$/);
    const r = await s.lookup();
    const b = (await r.json()) as any;
    expect(b.results[0]).toMatchObject({
      state: 'found',
      matches: [
        {
          id: item.id,
          source: 'human',
          review: 'unreviewed',
          provenance: { edition: payload().edition, passage: '1', origin: 'human' },
        },
      ],
    });
    expect(JSON.stringify(b)).not.toContain('contributor_id');
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect((await s.call(`/${item.id}`, undefined, null)).status).toBe(200);
    for (const aud of ['app-one', 'app-two']) {
      const crossApp = await s.call(
        '/lookup',
        {
          sourceLang: 'eng',
          targetLang: 'cmn',
          texts: [payload().sourceText],
          edition: payload().edition,
          passage: '1',
        },
        'reader',
        aud,
      );
      expect(((await crossApp.json()) as any).results[0].matches[0].id).toBe(item.id);
    }
  });
  it('binds reuse and correction to exact edition, passage, text, language and script', async () => {
    const s = setup();
    const { item } = (await (await s.submit()).json()) as any;
    for (const extra of [
      { edition: 'another-edition' },
      { passage: '2' },
      { texts: ['The little bird sings!'] },
      { targetScript: 'Hant' },
      { edition: undefined, passage: undefined },
    ]) {
      const result = (await (await s.lookup(extra)).json()) as any;
      expect(result.results[0].state).toBe('missing');
    }
    expect((await s.lookup({ edition: 'x', passage: undefined })).status).toBe(400);
    expect((await s.submit({ ...payload(), edition: 'changed', supersedes: item.id })).status).toBe(
      400,
    );
    const reverse = (await (
      await s.call(
        '/lookup',
        {
          sourceLang: 'cmn',
          targetLang: 'eng',
          texts: [payload().targetText],
          edition: payload().edition,
          passage: '1',
        },
        null,
      )
    ).json()) as any;
    expect(reverse.results[0].state).toBe('missing');
  });
  it('does not store misses, rejects app sessions and limits private history to author/admin', async () => {
    const s = setup();
    expect((await s.call('/contributions', payload(), null)).status).toBe(401);
    expect((await s.call('/contributions', payload(), 'author', 'app-one')).status).toBe(403);
    await s.lookup();
    expect(s.db.prepare('SELECT COUNT(*) n FROM translation_contributions').get()).toEqual({
      n: 0,
    });
    const { item } = (await (await s.submit()).json()) as any;
    expect((await s.call(`/contributions/${item.id}`, undefined, 'reader')).status).toBe(403);
    expect((await s.call(`/contributions/${item.id}`, undefined, 'admin')).status).toBe(200);
    expect(
      (
        await s.call(
          `/contributions/${item.id}/withdraw`,
          { version: item.id, note: 'bad' },
          'reader',
        )
      ).status,
    ).toBe(403);
  });
  it('makes duplicates idempotent, keeps immutable corrections and immediately withdraws current pointers', async () => {
    const s = setup();
    const { item: first } = (await (await s.submit()).json()) as any;
    const duplicate = await s.submit();
    expect(duplicate.status).toBe(200);
    expect(((await duplicate.json()) as any).item.id).toBe(first.id);
    const { item: second } = (await (
      await s.submit({ ...payload(), targetText: '小鸟唱歌。', supersedes: first.id })
    ).json()) as any;
    expect(((await (await s.lookup()).json()) as any).results[0].matches[0].id).toBe(second.id);
    expect((await s.call(`/${first.id}`, undefined, null)).status).toBe(404);
    const detail = (await (await s.call(`/contributions/${first.id}`)).json()) as any;
    expect(detail.item.status).toBe('superseded');
    expect(detail.item.targetText).toBe(payload().targetText);
    expect(detail.events.map((e: any) => e.action)).toContain('supersede');
    expect(() => s.db.exec("UPDATE translation_contributions SET payload='{}'")).toThrow(
      'immutable',
    );
    expect(
      (
        await s.call(`/contributions/${second.id}/withdraw`, {
          version: first.id,
          note: 'wrong version',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await s.call(`/contributions/${second.id}/withdraw`, {
          version: second.id,
          note: 'withdraw requested',
        })
      ).status,
    ).toBe(200);
    expect(((await (await s.lookup()).json()) as any).results[0].state).toBe('missing');
    expect(
      (await s.call(`/contributions/${second.id}/withdraw`, { version: second.id, note: 'again' }))
        .status,
    ).toBe(409);
  });
  it('restores earlier wording as a new immutable correction and republishes withdrawn text', async () => {
    const s = setup();
    const { item: a } = (await (await s.submit()).json()) as any;
    const { item: b } = (await (
      await s.submit({ ...payload(), targetText: '小鸟唱歌。', supersedes: a.id })
    ).json()) as any;
    const restored = await s.submit({ ...payload(), supersedes: b.id });
    expect(restored.status).toBe(201);
    const { item: c } = (await restored.json()) as any;
    expect(c).toMatchObject({
      status: 'published',
      supersedes: b.id,
      targetText: payload().targetText,
    });
    expect(c.id).not.toBe(a.id);
    expect(c.contentHash).not.toBe(a.contentHash);
    expect(((await (await s.lookup()).json()) as any).results[0].matches[0].id).toBe(c.id);
    const repeat = await s.submit({ ...payload(), supersedes: b.id });
    expect(repeat.status).toBe(200);
    expect(((await repeat.json()) as any).item.id).toBe(c.id);
    expect(
      (await s.call(`/contributions/${c.id}/withdraw`, { version: c.id, note: 'Withdraw' })).status,
    ).toBe(200);
    const republished = await s.submit();
    expect(republished.status).toBe(201);
    const { item: d } = (await republished.json()) as any;
    expect(d.status).toBe('published');
    expect(d.id).not.toBe(a.id);
    expect(d.id).not.toBe(c.id);
    expect(((await (await s.call(`/contributions/${a.id}`)).json()) as any).item.status).toBe(
      'superseded',
    );
    expect(((await (await s.call(`/contributions/${c.id}`)).json()) as any).item.status).toBe(
      'withdrawn',
    );
  });
  it('keeps concurrent identical publications idempotent', async () => {
    const s = setup();
    const replies = await Promise.all([s.submit(), s.submit()]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 201]);
    const items = await Promise.all(replies.map(async (r) => ((await r.json()) as any).item));
    expect(items[0].id).toBe(items[1].id);
    expect(
      s.db
        .prepare("SELECT count(*) n FROM translation_contributions WHERE status='published'")
        .get(),
    ).toEqual({ n: 1 });
  });
  it('deduplicates the same attributed version across contributors without transferring ownership', async () => {
    const s = setup();
    const { item } = (await (await s.submit()).json()) as any;
    const duplicate = await s.submit(payload(), 'reader');
    expect(duplicate.status).toBe(200);
    expect(((await duplicate.json()) as any).item).toMatchObject({
      id: item.id,
      canWithdraw: false,
    });
  });
  it('records exact-version reports in moderation without automatic withdrawal', async () => {
    const s = setup();
    const { item } = (await (await s.submit()).json()) as any;
    expect(
      (
        await s.call(
          `/contributions/${item.id}/report`,
          { version: 'old', note: 'wrong' },
          'reader',
        )
      ).status,
    ).toBe(409);
    for (let n = 0; n < 2; n++)
      expect(
        (
          await s.call(
            `/contributions/${item.id}/report`,
            { version: item.id, note: 'The wording is awkward.' },
            'reader',
          )
        ).status,
      ).toBe(200);
    expect(
      s.db
        .prepare(
          "SELECT count(*) n FROM content_reports WHERE app_id='console' AND content_type='translation'",
        )
        .get(),
    ).toEqual({ n: 1 });
    expect(((await (await s.lookup()).json()) as any).results[0].state).toBe('found');
  });
  it('bounds the active library while allowing a correction at capacity', async () => {
    const s = setup();
    const { item } = (await (await s.submit()).json()) as any;
    s.db.exec(
      `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<999) INSERT INTO translation_contributions(id,identity_hash,content_hash,contributor_id,payload,status,created_at) SELECT 'human:seed-'||x,'identity','hash-'||x,'seed','{}','published',0 FROM n;`,
    );
    expect((await s.submit({ ...payload(), passage: '2' })).status).toBe(409);
    expect(
      (await s.submit({ ...payload(), targetText: '小鸟唱歌。', supersedes: item.id })).status,
    ).toBe(201);
    expect(
      s.db
        .prepare("SELECT count(*) n FROM translation_contributions WHERE status='published'")
        .get(),
    ).toEqual({ n: 1000 });
  });
  it('bounds active UTF-8 bytes transactionally and subtracts the replaced version', async () => {
    const s = setup();
    const original = { ...payload(), targetText: '小鸟正在歌唱。' };
    const { item } = (await (await s.submit(original)).json()) as any;
    const active = s.db
      .prepare(
        "SELECT length(CAST(payload AS BLOB)) n FROM translation_contributions WHERE id='" +
          item.id +
          "'",
      )
      .get() as { n: number };
    await s.d1
      .prepare(
        "INSERT INTO translation_contributions VALUES ('human:large','other','other','seed',?,NULL,'published',0)",
      )
      .bind('x'.repeat(TRANSLATION_BYTE_CAPACITY - active.n))
      .run();
    expect((await s.submit({ ...payload(), passage: '2' })).status).toBe(409);
    expect((await s.submit({ ...payload(), supersedes: item.id })).status).toBe(201);
    expect(
      s.db
        .prepare(
          "SELECT sum(length(CAST(payload AS BLOB))) n FROM translation_contributions WHERE status='published'",
        )
        .get(),
    ).toHaveProperty('n', TRANSLATION_BYTE_CAPACITY - new TextEncoder().encode('正').length);
  });
  it('allows only one correction when concurrent submissions race on the same version', async () => {
    const s = setup();
    const { item } = (await (await s.submit()).json()) as any;
    const results = await Promise.all(
      ['小鸟唱歌。', '小鸟正在唱歌。'].map((targetText) =>
        s.submit({ ...payload(), targetText, supersedes: item.id }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(
      s.db
        .prepare("SELECT count(*) n FROM translation_contributions WHERE status='published'")
        .get(),
    ).toEqual({ n: 1 });
  });
});
