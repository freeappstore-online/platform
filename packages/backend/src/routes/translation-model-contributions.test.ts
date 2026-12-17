import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../index.js';
import { _resetJwksCache } from '../lib/github-oidc.js';
import { nativeHash } from '../lib/native-companion.js';
import { signSession } from '../lib/session.js';
import { hasSqlite, sqliteD1 } from '../lib/sqlite-d1.testutil.js';
import { APP_ORG_ID, DEPLOY_AUDIENCE } from './deploy.js';

const KEY = 'a'.repeat(64),
  PROFILE = 'opus-mt-en-zh-xenova-046f55a-q8-v1';
async function payload() {
  const sourceText = 'The little bird sings.',
    targetText = '小鸟在歌唱。';
  return {
    origin: 'model',
    publicConsent: true,
    sourceText,
    targetText,
    sourceLang: 'eng',
    targetLang: 'cmn',
    sourceScript: 'Latn',
    targetScript: 'Hans',
    edition: 'edition-1',
    passage: '1',
    sourceAttribution: {
      author: 'Source author',
      license: 'public-domain',
      url: 'https://example.org/edition-1',
    },
    targetAttribution: {
      author: 'OPUS-MT generated translation',
      license: 'CC0-1.0',
      url: 'https://huggingface.co/Helsinki-NLP/opus-mt-en-zh',
    },
    generation: {
      profileId: PROFILE,
      runtimeVersion: '3.8.1',
      inputSha256: await nativeHash(sourceText),
      outputSha256: await nativeHash(targetText),
      runUrl: 'https://github.com/freeappstore-online/books/actions/runs/123',
      segmentation: 'passage-v1',
    },
  };
}
const b64 = (a: Uint8Array) =>
  btoa(String.fromCharCode(...a))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
const json64 = (v: unknown) => b64(new TextEncoder().encode(JSON.stringify(v)));
describe.skipIf(!hasSqlite)('bounded model-origin app publication', () => {
  let privateKey: CryptoKey, jwk: JsonWebKey & { kid: string };
  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;
    privateKey = pair.privateKey;
    jwk = {
      ...((await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey),
      kid: 'translation',
    };
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    _resetJwksCache();
  });
  async function oidc(extra: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    const head = json64({ alg: 'RS256', kid: 'translation' }),
      body = json64({
        iss: 'https://token.actions.githubusercontent.com',
        aud: DEPLOY_AUDIENCE,
        sub: 'repo:freeappstore-online/books:ref:refs/heads/main',
        repository: 'freeappstore-online/books',
        repository_owner: 'freeappstore-online',
        repository_owner_id: APP_ORG_ID,
        repository_id: '42',
        ref: 'refs/heads/main',
        run_id: '123',
        iat: now,
        exp: now + 300,
        ...extra,
      });
    return `${head}.${body}.${b64(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${head}.${body}`))))}`;
  }
  function setup() {
    const { db, d1 } = sqliteD1();
    db.exec(
      "INSERT INTO users(id,github_id,github_login,created_at) VALUES ('owner',1,'alice',0),('reader',2,'bob',0); INSERT INTO apps(id,owner_login,created_at) VALUES ('books','alice',0); INSERT INTO app_repositories(app_id,repository_id,repository,pinned_at) VALUES ('books','42','freeappstore-online/books',0);",
    );
    const env = { DB: d1, SESSION_SIGNING_KEY: KEY };
    _resetJwksCache();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ keys: [jwk] })),
    );
    const request = (path: string, body?: unknown, token?: string) =>
      app.request(
        `/v1/${path}`,
        {
          method: body ? 'POST' : 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        },
        env,
      );
    return {
      db,
      request,
      submit: async (body: unknown = undefined, token: Promise<string> | string = oidc()) =>
        request('apps/books/translations/contributions', body ?? (await payload()), await token),
    };
  }
  it('publishes pinned-main workflow text immediately with honest model provenance and reusable edition binding', async () => {
    const s = setup();
    const response = await s.submit();
    expect(response.status).toBe(201);
    const { item } = (await response.json()) as any;
    expect(item.id).toMatch(/^model:/);
    expect(item.status).toBe('published');
    expect(s.db.prepare('SELECT contributor_id FROM translation_contributions').get()).toEqual({
      contributor_id: 'repo:42',
    });
    const lookup = await s.request('translations/lookup', {
      sourceLang: 'eng',
      targetLang: 'cmn',
      targetScript: 'Hans',
      texts: ['The little bird sings.'],
      edition: 'edition-1',
      passage: '1',
    });
    expect(((await lookup.json()) as any).results[0].matches[0]).toMatchObject({
      id: item.id,
      source: 'model',
      review: 'unreviewed',
      provenance: { origin: 'model', generation: { profileId: PROFILE } },
    });
    expect((await s.request(`translations/${item.id}`)).status).toBe(200);
    const plain = await s.request('translations/lookup', {
      sourceLang: 'eng',
      targetLang: 'cmn',
      texts: ['The little bird sings.'],
    });
    expect(((await plain.json()) as any).results[0].state).toBe('missing');
    const profiles = (await (await s.request('translations/profiles')).json()) as any;
    expect(profiles.profiles[0].files).toHaveLength(10);
    expect(profiles.profiles[0].downloadBytes).toBeGreaterThan(100000000);
    expect(
      (
        await s.request(
          'translations/contributions',
          await payload(),
          await signSession('owner', KEY, { aud: 'console' }),
        )
      ).status,
    ).toBe(400);
  });
  it('enforces signature, pinned repository ID, main ref and authenticated run provenance', async () => {
    const s = setup();
    for (const claims of [
      { repository_id: '43' },
      { ref: 'refs/heads/dev' },
      { repository_owner_id: 'wrong' },
    ])
      expect((await s.submit(undefined, oidc(claims))).status).toBe(403);
    expect((await s.submit(undefined, 'invalid.jwt.token')).status).toBe(401);
    const p = await payload();
    expect(
      (
        await s.submit({
          ...p,
          generation: { ...p.generation, runUrl: p.generation.runUrl.replace('/123', '/999') },
        })
      ).status,
    ).toBe(403);
    expect((await s.submit(undefined, oidc({ run_id: undefined }))).status).toBe(403);
    expect((await s.request('apps/books/translations/contributions', p)).status).toBe(401);
  });
  it('permits the first-party owner and refuses app-audience or different users', async () => {
    const s = setup();
    expect((await s.submit(undefined, signSession('owner', KEY, { aud: 'books' }))).status).toBe(
      403,
    );
    expect((await s.submit(undefined, signSession('reader', KEY, { aud: 'console' }))).status).toBe(
      403,
    );
    expect((await s.submit(undefined, signSession('owner', KEY, { aud: 'console' }))).status).toBe(
      201,
    );
  });
  it('rejects unsupported profile/runtime, language/script, malformed input and mismatched digests', async () => {
    const s = setup(),
      p = await payload();
    for (const bad of [
      { generation: { ...p.generation, profileId: 'unapproved' } },
      { generation: { ...p.generation, runtimeVersion: 'latest' } },
      { generation: { ...p.generation, inputSha256: '0'.repeat(64) } },
      { generation: { ...p.generation, outputSha256: '0'.repeat(64) } },
      { generation: { ...p.generation, segmentation: 'truncated' } },
      { sourceLang: 'fra' },
      { targetScript: 'Hant' },
      { sourceText: 'x'.repeat(501) },
      { sourceText: 'bad\ud800' },
      { origin: 'human' },
      { publicConsent: false },
    ])
      expect((await s.submit({ ...p, ...bad })).status).toBe(400);
  });
  it('makes retries idempotent and rejects corrections after the exact parent changes', async () => {
    const s = setup(),
      p = await payload();
    const { item: first } = (await (await s.submit(p)).json()) as any;
    expect((await s.submit(p)).status).toBe(200);
    const targetText = '小鸟唱歌。',
      next = {
        ...p,
        targetText,
        supersedes: first.id,
        generation: { ...p.generation, outputSha256: await nativeHash(targetText) },
      };
    const { item: second } = (await (await s.submit(next)).json()) as any;
    expect(second.status).toBe('published');
    const staleText = '小鸟正在歌唱。';
    expect(
      (
        await s.submit({
          ...next,
          targetText: staleText,
          generation: { ...next.generation, outputSha256: await nativeHash(staleText) },
        })
      ).status,
    ).toBe(409);
    const mismatch = await s.submit({
      ...next,
      sourceText: 'A different bird.',
      generation: { ...next.generation, inputSha256: await nativeHash('A different bird.') },
    });
    expect(mismatch.status).toBe(400);
  });
});
