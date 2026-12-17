/** Explicit public human contributions. Language quality is not automatically assessed. */
import { type Context, Hono } from 'hono';
import { type CurrentUser, HttpError, isAdmin, requireConsoleUser } from '../lib/auth.js';
import { nativeBody, nativeHash } from '../lib/native-companion.js';
import type { PublicTranslation, TranslationCredit } from '../lib/public-translations.js';
import type { Env } from '../types.js';
import { fileReport } from './reports.js';

type Ctx = Context<{ Bindings: Env }>;
export const translationContributionRoutes = new Hono<{ Bindings: Env }>();
const root = '/translations/contributions';
export const TRANSLATION_CAPACITY = 1000;
export const TRANSLATION_BYTE_CAPACITY = 8 * 1024 * 1024;
interface Payload {
  origin: 'human';
  sourceText: string;
  targetText: string;
  sourceLang: string;
  targetLang: string;
  sourceScript: string;
  targetScript: string;
  edition: string;
  passage: string;
  sourceAttribution: TranslationCredit;
  targetAttribution: TranslationCredit;
  publicConsent: true;
}
interface Row {
  id: string;
  identity_hash: string;
  content_hash: string;
  contributor_id: string;
  payload: string;
  supersedes: string | null;
  status: 'published' | 'withdrawn' | 'superseded';
  created_at: number;
}
function text(value: unknown, max: number): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    [...value].some(
      (ch) =>
        (ch.charCodeAt(0) < 32 && !['\n', '\r', '\t'].includes(ch)) ||
        (ch.length === 1 && ch.charCodeAt(0) >= 0xd800 && ch.charCodeAt(0) <= 0xdfff),
    )
  )
    throw new HttpError(400, `expected nonempty text up to ${max} characters`);
  return value.normalize('NFC').trim();
}
function credit(value: unknown, source: boolean): TranslationCredit {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'credit required');
  const v = value as Record<string, unknown>;
  const author = text(v.author, 200);
  const license = text(v.license, 40);
  if (!['CC0-1.0', 'CC-BY-4.0', ...(source ? ['public-domain'] : [])].includes(license))
    throw new HttpError(400, 'unsupported text license');
  const url = text(v.url, 2000);
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error();
  } catch {
    throw new HttpError(400, 'credit URL must use HTTPS');
  }
  return { author, license, url };
}
const placeholders = (value: string) =>
  [...value.matchAll(/\{\{[^{}]+\}\}|\{[\w.]+\}|%(?:\d+\$)?[sdif]/g)]
    .map((m) => m[0])
    .sort()
    .join('\n');
export function contributionPayload(body: Record<string, unknown>): Payload {
  if (body.origin !== 'human')
    throw new HttpError(400, 'only human-authored contributions are supported');
  if (body.publicConsent !== true)
    throw new HttpError(400, 'explicit permission to publish licensed public text required');
  const lang = (v: unknown) => {
    const s = text(v, 3);
    if (!/^[a-z]{3}$/.test(s)) throw new HttpError(400, 'use ISO 639-3 language codes');
    return s;
  };
  const script = (v: unknown) => {
    if (v === undefined || v === '') return '';
    const s = text(v, 4);
    if (!/^[A-Z][a-z]{3}$/.test(s)) throw new HttpError(400, 'use ISO 15924 script codes');
    return s;
  };
  const sourceLang = lang(body.sourceLang),
    targetLang = lang(body.targetLang);
  if (sourceLang === targetLang) throw new HttpError(400, 'languages must differ');
  const sourceText = text(body.sourceText, 10000),
    targetText = text(body.targetText, 10000);
  if (placeholders(sourceText) !== placeholders(targetText))
    throw new HttpError(400, 'translation placeholders must match the source');
  return {
    origin: 'human',
    sourceText,
    targetText,
    sourceLang,
    targetLang,
    sourceScript: script(body.sourceScript),
    targetScript: script(body.targetScript),
    edition: text(body.edition, 500),
    passage: text(body.passage, 200),
    sourceAttribution: credit(body.sourceAttribution, true),
    targetAttribution: credit(body.targetAttribution, false),
    publicConsent: true,
  };
}
const rowById = (c: Ctx, id: string) =>
  c.env.DB.prepare('SELECT * FROM translation_contributions WHERE id=?').bind(id).first<Row>();
const fields = (r: Row, user: CurrentUser, env: Env) => ({
  ...(JSON.parse(r.payload) as Payload),
  id: r.id,
  contentHash: r.content_hash,
  supersedes: r.supersedes,
  status: r.status,
  createdAt: r.created_at,
  canWithdraw: r.status === 'published' && (r.contributor_id === user.id || isAdmin(user, env)),
});
async function access(c: Ctx) {
  c.header('Cache-Control', 'no-store');
  const user = await requireConsoleUser(c);
  const rate = await c.env.SPEECH_RATE?.limit({ key: `translation-write:${user.id}` });
  if (rate && !rate.success) {
    c.header('Retry-After', '60');
    throw new HttpError(429, 'translation contribution rate exceeded');
  }
  return user;
}
translationContributionRoutes.get(root, async (c) => {
  const user = await access(c);
  const cursor = c.req.query('cursor') ?? '';
  const rawLimit = c.req.query('limit') ?? '50';
  if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) throw new HttpError(400, 'invalid limit');
  const limit = Math.min(100, Number(rawLimit));
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM translation_contributions WHERE id>? ${isAdmin(user, c.env) ? '' : 'AND contributor_id=?'} ORDER BY id LIMIT ?`,
  )
    .bind(cursor, ...(isAdmin(user, c.env) ? [] : [user.id]), limit + 1)
    .all<Row>();
  return c.json({
    items: results.slice(0, limit).map((r) => fields(r, user, c.env)),
    nextCursor: results.length > limit ? results[limit - 1]!.id : null,
  });
});
translationContributionRoutes.post(root, async (c) => {
  const user = await access(c);
  const body = await nativeBody(c, 128000);
  const payload = contributionPayload(body);
  const identity = JSON.stringify([
    payload.sourceText,
    payload.sourceLang,
    payload.targetLang,
    payload.sourceScript,
    payload.targetScript,
    payload.edition,
    payload.passage,
    'human-v1',
  ]);
  const identityHash = await nativeHash(identity);
  const supersedes =
    body.supersedes === undefined || body.supersedes === null || body.supersedes === ''
      ? null
      : text(body.supersedes, 200);
  // The parent is part of the immutable version's provenance. Historical
  // payloads can be restored without reusing an inactive version's identity.
  const contentHash = await nativeHash(JSON.stringify({ payload, supersedes }));
  const duplicate = await c.env.DB.prepare(
    "SELECT * FROM translation_contributions WHERE content_hash=? AND status='published'",
  )
    .bind(contentHash)
    .first<Row>();
  if (duplicate) return c.json({ item: fields(duplicate, user, c.env) });
  if (supersedes) {
    const prior = await rowById(c, supersedes);
    if (!prior) throw new HttpError(404, 'unknown translation version');
    if (prior.contributor_id !== user.id && !isAdmin(user, c.env))
      throw new HttpError(403, 'not the contributor');
    if (prior.identity_hash !== identityHash)
      throw new HttpError(
        400,
        'correction must match exact source edition, passage and language identity',
      );
    if (prior.status !== 'published') throw new HttpError(409, 'version is no longer published');
  }
  const id = `human:${crypto.randomUUID()}`,
    now = Date.now();
  const inserts = [
    c.env.DB.prepare(`INSERT OR IGNORE INTO translation_contributions(id,identity_hash,content_hash,contributor_id,payload,supersedes,status,created_at)
    SELECT ?,?,?,?,?,?,'published',? WHERE (SELECT count(*) FROM translation_contributions WHERE status='published') < ? + CASE WHEN ? IS NULL THEN 0 ELSE 1 END
    AND (SELECT coalesce(sum(length(CAST(payload AS BLOB))),0) FROM translation_contributions WHERE status='published' AND (? IS NULL OR id!=?)) + length(CAST(? AS BLOB)) <= ?
    AND (SELECT count(*) FROM translation_contributions WHERE contributor_id=?) < 1000
    AND (? IS NULL OR EXISTS(SELECT 1 FROM translation_contributions WHERE id=? AND status='published'))`).bind(
      id,
      identityHash,
      contentHash,
      user.id,
      JSON.stringify(payload),
      supersedes,
      now,
      TRANSLATION_CAPACITY,
      supersedes,
      supersedes,
      supersedes,
      JSON.stringify(payload),
      TRANSLATION_BYTE_CAPACITY,
      user.id,
      supersedes,
      supersedes,
    ),
    c.env.DB.prepare(
      `INSERT INTO translation_contribution_events SELECT ?,id,?,'publish','',? FROM translation_contributions WHERE id=?`,
    ).bind(crypto.randomUUID(), user.id, now, id),
  ];
  if (supersedes)
    inserts.push(
      c.env.DB.prepare(
        `INSERT INTO translation_contribution_events SELECT ?,id,?,'supersede',?,? FROM translation_contributions WHERE id=? AND EXISTS(SELECT 1 FROM translation_contributions WHERE id=?)`,
      ).bind(crypto.randomUUID(), user.id, id, now, supersedes, id),
      c.env.DB.prepare(
        `UPDATE translation_contributions SET status='superseded' WHERE id=? AND EXISTS(SELECT 1 FROM translation_contributions WHERE id=?)`,
      ).bind(supersedes, id),
    );
  await c.env.DB.batch(inserts);
  const saved = await rowById(c, id);
  if (!saved) {
    const retry = await c.env.DB.prepare(
      "SELECT * FROM translation_contributions WHERE content_hash=? AND status='published'",
    )
      .bind(contentHash)
      .first<Row>();
    if (retry) return c.json({ item: fields(retry, user, c.env) });
    throw new HttpError(409, 'capacity reached or source version changed; refresh before retrying');
  }
  return c.json({ item: fields(saved, user, c.env) }, 201);
});
translationContributionRoutes.get(`${root}/:id`, async (c) => {
  const user = await access(c),
    row = await rowById(c, c.req.param('id'));
  if (!row) throw new HttpError(404, 'unknown translation version');
  if (row.contributor_id !== user.id && !isAdmin(user, c.env))
    throw new HttpError(403, 'not the contributor');
  const { results } = await c.env.DB.prepare(
    'SELECT id,action,note,created_at AS createdAt FROM translation_contribution_events WHERE version_id=? ORDER BY created_at DESC,id DESC LIMIT 101',
  )
    .bind(row.id)
    .all();
  return c.json({
    item: fields(row, user, c.env),
    events: results.slice(0, 100),
    eventsTruncated: results.length > 100,
  });
});
translationContributionRoutes.post(`${root}/:id/withdraw`, async (c) => {
  const user = await access(c),
    row = await rowById(c, c.req.param('id'));
  if (!row) throw new HttpError(404, 'unknown translation version');
  if (row.contributor_id !== user.id && !isAdmin(user, c.env))
    throw new HttpError(403, 'not the contributor');
  const body = await nativeBody(c, 4000);
  if (body.version !== row.id) throw new HttpError(409, 'exact version required');
  const note = text(body.note, 1000),
    eventId = crypto.randomUUID();
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO translation_contribution_events SELECT ?,id,?,'withdraw',?,? FROM translation_contributions WHERE id=? AND status='published'`,
    ).bind(eventId, user.id, note, Date.now(), row.id),
    c.env.DB.prepare(
      `UPDATE translation_contributions SET status='withdrawn' WHERE id=? AND EXISTS(SELECT 1 FROM translation_contribution_events WHERE id=?)`,
    ).bind(row.id, eventId),
  ]);
  if (
    !(await c.env.DB.prepare('SELECT id FROM translation_contribution_events WHERE id=?')
      .bind(eventId)
      .first())
  )
    throw new HttpError(409, 'version no longer published');
  return c.json({ item: fields((await rowById(c, row.id))!, user, c.env) });
});
translationContributionRoutes.post(`${root}/:id/report`, async (c) => {
  const user = await access(c),
    row = await rowById(c, c.req.param('id'));
  if (!row) throw new HttpError(404, 'unknown translation version');
  const body = await nativeBody(c, 4000);
  if (body.version !== row.id) throw new HttpError(409, 'exact version required');
  const note = text(body.note, 500);
  await fileReport(
    c,
    'console',
    user.id,
    { reason: body.reason ?? 'wrong', note },
    { contentId: row.id, contentType: 'translation' },
  );
  await c.env.DB.prepare(
    `INSERT OR IGNORE INTO translation_contribution_events VALUES (?,?,?,'report',?,?)`,
  )
    .bind(crypto.randomUUID(), row.id, user.id, note, Date.now())
    .run();
  return c.json({ ok: true });
});

/** Bounded first release: no more than 1,000 active contributions can be published. */
export async function contributedTranslations(env: Env): Promise<PublicTranslation[]> {
  if (!env.DB) return []; // Imported-only fixture/environment.
  const { results } = await env.DB.prepare(
    "SELECT * FROM translation_contributions WHERE status='published' ORDER BY id LIMIT 1000",
  ).all<Row>();
  return results.map((r) => {
    const p = JSON.parse(r.payload) as Payload;
    return {
      ...p,
      id: r.id,
      source: 'human',
      sourceId: p.passage,
      targetId: r.id,
      sourceUrl: p.sourceAttribution.url,
      targetUrl: p.targetAttribution.url,
      sourceAudio: [],
      targetAudio: [],
      review: 'unreviewed',
      importedAt: r.created_at,
      provenance: {
        origin: 'human',
        edition: p.edition,
        passage: p.passage,
        contentHash: r.content_hash,
        supersedes: r.supersedes,
      },
    };
  });
}
