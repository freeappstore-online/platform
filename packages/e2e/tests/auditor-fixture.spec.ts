import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import type { ViewportReport } from '../../quality/src/index.js';

// Provided by Node at runtime; declared inline because @playwright/test
// doesn't pull in @types/node and we don't want to add it just for one ref.
declare const process: { env: Record<string, string | undefined> };

/**
 * Live mirror of the auditor fixture on the FreeAppStore storefront.
 *
 * Companion to packages/quality/src/fixture.test.ts. The unit suite
 * proves snapshot() handles the right *shapes* in jsdom; this suite
 * proves the deployed fixture, the published @freeappstore/quality reporter,
 * and a real Chromium engine all agree on the verdict under production CSP.
 *
 * Adding a new fixture scenario? Add its id to CANONICAL_SCENARIOS,
 * then either register a `scenario(id, ...)` block or add an entry
 * to NOT_LIVE_TESTABLE with the reason. The coverage guard test at
 * the bottom — and an additional cross-check that scrapes the live
 * fixture index — fail loudly otherwise.
 */

/**
 * Production URL. The fixture deploys path-based under the storefront
 * (build.js copies audit-fixture/ into
 * dist/audit-fixture/). A subdomain deploy would also work — and
 * snapshot()'s appId regex is biased toward subdomains — but path is
 * simpler since GitHub Actions auto-deploys the storefront on every push.
 *
 * Override via FAS_FIXTURE_BASE for local dev (e.g. point at a
 * Python http.server hosting audit-fixture/) or a staging URL.
 */
const FIXTURE_BASE = (
  process.env.FAS_FIXTURE_BASE ?? 'https://freeappstore.online/audit-fixture'
).replace(/\/+$/, '');

/** The reporter URL the fixture imports. Bump together with fixture.js. */
const REPORTER_URL = 'https://esm.sh/@freeappstore/quality@0.1.0';

/**
 * Serve the whole repository-built ESM tree, not just index.js: the reporter
 * re-exports sibling modules. Map them to the URLs the browser resolves relative
 * to the fixture's pinned entry, allowing only these exact local modules through
 * the network isolation. e2e-live.yml builds this directory, and ViewportReport
 * comes from the same source as these measurements.
 */
const REPORTER_DIST = new URL('../../quality/dist/', import.meta.url);
const REPORTER_MODULES = new Map(
  readdirSync(fileURLToPath(REPORTER_DIST), { recursive: true })
    .filter((name) => name.endsWith('.js') && !name.endsWith('.test.js'))
    .map((name) => {
      const relative = name.replaceAll('\\', '/');
      return [
        relative === 'index.js' ? REPORTER_URL : new URL(relative, REPORTER_URL).href,
        readFileSync(new URL(relative, REPORTER_DIST), 'utf8'),
      ] as const;
    }),
);

const FIXTURE_ORIGIN = new URL(FIXTURE_BASE).origin;

/**
 * Run the browser as if only the fixture host were reachable: the pinned
 * reporter modules are fulfilled from the local build and every other off-origin
 * request is aborted. The URL is unchanged, so the fixture's route-scoped
 * production CSP is still enforced on the import — no bypassCSP.
 */
async function isolateNetwork(context: BrowserContext): Promise<void> {
  await context.route('**/*', (route) => {
    const url = route.request().url();
    const source = REPORTER_MODULES.get(url);
    if (source !== undefined) {
      return route.fulfill({
        status: 200,
        contentType: 'text/javascript',
        // Cross-origin module scripts must pass CORS.
        headers: { 'access-control-allow-origin': '*' },
        body: source,
      });
    }
    if (new URL(url).origin === FIXTURE_ORIGIN) return route.continue();
    return route.abort('internetdisconnected');
  });
}

test.beforeEach(async ({ context }) => {
  await isolateNetwork(context);
});

/**
 * If the fixture host has the production *.freegamestore.online shape,
 * snapshot()'s appId regex extracts the leftmost label. For other
 * hosts (local dev, staging on a different domain) the regex returns
 * '' and we don't assert any specific id. Mirrors the source-of-truth
 * regex in packages/quality/src/index.ts.
 */
const EXPECTED_APP_ID = (() => {
  const host = new URL(FIXTURE_BASE).hostname;
  const m = /^([^.]+)\.(?:freeappstore|freegamestore)\.online$/.exec(host);
  return m?.[1] ?? '';
})();

/**
 * Mirror of CANONICAL_SCENARIOS in packages/quality/src/fixture.test.ts.
 * The fixture-index sanity test below cross-checks this against the
 * deployed page, so genuine drift between this list and the spec
 * surfaces in CI.
 */
const CANONICAL_SCENARIOS = [
  'fits',
  'scroll-x',
  'scroll-y',
  'clip-inner',
  'clip-inner-y',
  'vh-bug',
  'gap-mid',
  'landscape-only-bad',
  'no-reporter',
  'large-scrollwidth-fp',
] as const;
type ScenarioId = (typeof CANONICAL_SCENARIOS)[number];

const NOT_LIVE_TESTABLE: Partial<Record<ScenarioId, string>> = {
  'vh-bug':
    'Requires real iOS Safari URL-bar dynamics — desktop Chromium and a fixed Playwright viewport cannot reproduce the visualViewport vs layoutViewport split.',
  'no-reporter':
    'Asserts the *absence* of postMessage. Covered explicitly by the dedicated test below, not via the registered-scenario path.',
};

/** Populated by scenario() at registration time; checked by the coverage guard. */
const REGISTERED_SCENARIOS = new Set<ScenarioId>();

function scenario(id: ScenarioId, fn: () => void): void {
  if (REGISTERED_SCENARIOS.has(id)) {
    throw new Error(`Duplicate scenario registration: ${id}`);
  }
  REGISTERED_SCENARIOS.add(id);
  test.describe(`fixture: ${id}`, fn);
}

/**
 * Navigate to a fixture scenario at a specific viewport, then ask the
 * page for a snapshot via the reporter. The fixture itself already imports +
 * initialises the reporter; we import the same pinned URL (served locally by
 * isolateNetwork) under the strict, route-scoped fixture CSP because a
 * top-level page has no parent for the reporter to post to.
 */
async function snapshotAt(
  page: Page,
  id: ScenarioId,
  viewport: { width: number; height: number },
): Promise<ViewportReport> {
  await page.setViewportSize(viewport);
  // networkidle waits for the fixture's reporter module to settle.
  await page.goto(`${FIXTURE_BASE}/?scenario=${id}`, { waitUntil: 'networkidle' });
  // Layout depends on font metrics; document.fonts.ready is the
  // browser's own "fonts settled" signal — deterministic and faster
  // than a fixed timeout.
  await page.evaluate(() => document.fonts?.ready ?? Promise.resolve());
  return await page.evaluate(async (url) => {
    const m = await import(url);
    return m.snapshot() as ViewportReport;
  }, REPORTER_URL);
}

/**
 * One-shot reachability probe. With this, an unreachable fixture
 * fails ONCE with a clear message instead of producing N×projects
 * timeouts that bury the actual cause.
 */
test.beforeAll(async () => {
  let res: Response;
  try {
    res = await fetch(`${FIXTURE_BASE}/`, { method: 'GET' });
  } catch (err) {
    throw new Error(
      `Auditor fixture unreachable at ${FIXTURE_BASE}\n` +
        `Cause: ${(err as Error).message}\n` +
        `Override the host with FAS_FIXTURE_BASE=https://your-host (e.g. a wrangler pages dev URL).`,
    );
  }
  if (!res.ok) {
    throw new Error(
      `Auditor fixture at ${FIXTURE_BASE}/ returned HTTP ${res.status}\n` +
        `Override the host with FAS_FIXTURE_BASE=https://your-host (e.g. a wrangler pages dev URL).`,
    );
  }
});

scenario('fits', () => {
  test('iPhone 15 portrait: no scroll, no clipping', async ({ page }) => {
    const s = await snapshotAt(page, 'fits', { width: 393, height: 852 });
    expect(s.document.scrollsX).toBe(false);
    expect(s.document.scrollsY).toBe(false);
    expect(s.clipping).toEqual([]);
    expect(s.appId).toBe(EXPECTED_APP_ID);
  });
});

scenario('scroll-x', () => {
  test('iPhone 15 portrait: scrollsX=true (9999px content)', async ({ page }) => {
    const s = await snapshotAt(page, 'scroll-x', { width: 393, height: 852 });
    expect(s.document.scrollsX).toBe(true);
  });
});

scenario('scroll-y', () => {
  test('iPhone 15 portrait: scrollsY=true (9999px content)', async ({ page }) => {
    const s = await snapshotAt(page, 'scroll-y', { width: 393, height: 852 });
    expect(s.document.scrollsY).toBe(true);
  });
});

scenario('clip-inner', () => {
  test('document fits but a .clipper element clips horizontally', async ({ page }) => {
    const s = await snapshotAt(page, 'clip-inner', { width: 393, height: 852 });
    expect(s.document.scrollsX).toBe(false);
    const hit = s.clipping.find((c) => c.selector.includes('clipper'));
    expect(hit, 'expected at least one .clipper hit in s.clipping').toBeDefined();
    expect(hit?.clipsX).toBe(true);
    expect(hit?.clipsY).toBe(false);
  });
});

scenario('clip-inner-y', () => {
  test('a 50px-tall .clipper element clips its tall child vertically', async ({ page }) => {
    const s = await snapshotAt(page, 'clip-inner-y', { width: 393, height: 852 });
    expect(s.document.scrollsY).toBe(false);
    const hit = s.clipping.find((c) => c.selector.includes('clipper'));
    expect(hit).toBeDefined();
    expect(hit?.clipsY).toBe(true);
  });
});

scenario('gap-mid', () => {
  /**
   * Width-dependent CSS @media rules release the 700px min-width below
   * 600 and at/above 769. Validates the reporter sees the page as the
   * browser actually lays it out at three representative widths. The
   * complementary scoring test (bucket-summed share) lives in
   * packages/quality/src/index.test.ts.
   *
   * Same fixture-narrative caveat as the unit test: the fixture's
   * "fails at 600/768" is half-right under box-sizing: border-box;
   * 768-32=736 fits a 700px-min-width child. Only 600 actually scrolls.
   */
  test('narrow viewport (393×852): @media releases min-width — fits', async ({ page }) => {
    const s = await snapshotAt(page, 'gap-mid', { width: 393, height: 852 });
    expect(s.document.scrollsX).toBe(false);
  });

  test('mid viewport (600×800): 700px min-width child overflows', async ({ page }) => {
    const s = await snapshotAt(page, 'gap-mid', { width: 600, height: 800 });
    expect(s.document.scrollsX).toBe(true);
  });

  test('wide viewport (1024×1366): @media releases min-width — fits', async ({ page }) => {
    const s = await snapshotAt(page, 'gap-mid', { width: 1024, height: 1366 });
    expect(s.document.scrollsX).toBe(false);
  });
});

scenario('landscape-only-bad', () => {
  /**
   * Layout fits in portrait; under @media (orientation: landscape) the
   * .ok element grows to 1500px and overflows every device narrower
   * than that. The complementary "overall = min(portrait, landscape)"
   * scoring assertion lives in packages/quality/src/index.test.ts.
   *
   * Playwright treats viewport WIDTH > HEIGHT as landscape — same rule
   * the CSS @media uses — so simply setting a wide-and-short viewport
   * is enough to trigger the breakpoint.
   */
  test('portrait viewport (393×852): no width override — fits', async ({ page }) => {
    const s = await snapshotAt(page, 'landscape-only-bad', { width: 393, height: 852 });
    expect(s.document.scrollsX).toBe(false);
  });

  test('landscape viewport (852×393): @media forces 1500px — overflows', async ({ page }) => {
    const s = await snapshotAt(page, 'landscape-only-bad', { width: 852, height: 393 });
    expect(s.document.scrollsX).toBe(true);
  });
});

scenario('large-scrollwidth-fp', () => {
  test('20-col grid with sub-pixel rounding does NOT register as clipping', async ({ page }) => {
    const s = await snapshotAt(page, 'large-scrollwidth-fp', { width: 393, height: 852 });
    // The 1px tolerance in snapshot() should swallow the grid's
    // scrollWidth - clientWidth delta for fractional column sizes.
    const gridHits = s.clipping.filter((c) => c.selector.includes('grid'));
    expect(gridHits).toEqual([]);
  });
});

/**
 * Dedicated no-reporter test. Cannot use snapshotAt() here because the
 * fixture deliberately doesn't load the reporter for this scenario, so
 * the dynamic import inside page.evaluate would itself BE the reporter
 * load — defeating the test. We assert by listening for postMessages
 * during a fixed window and confirming the reporter never posts on its
 * own.
 */
test('no-reporter: page never posts a fas:quality message', async ({ page }) => {
  // Set window.parent.postMessage equivalent: the reporter only posts
  // when window.parent !== window. On a top-level Playwright page they
  // are equal, so even a normally-loaded reporter would no-op. We have
  // to detect the *absence of the import itself*. Easiest: watch
  // network for esm.sh/@freeappstore/quality and assert no such
  // request is made.
  const reporterRequests: string[] = [];
  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('@freeappstore/quality') || url.includes('freeappstore-quality')) {
      reporterRequests.push(url);
    }
  });
  await page.goto(`${FIXTURE_BASE}/?scenario=no-reporter`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  expect(
    reporterRequests,
    `no-reporter scenario must not import the reporter; saw: ${reporterRequests.join(', ')}`,
  ).toEqual([]);
});

/**
 * The dashboard sees reports from an iframe, not from a top-level fixture.
 * This is deliberately run with CSP enforcement enabled: it proves the
 * route-specific esm.sh allowance, same-origin framing allowance, and the
 * external fixture module all work together in a real browser. The fixture's
 * own reporter import is served locally by isolateNetwork.
 */
async function reportFromFrame(
  page: Page,
  id: Exclude<ScenarioId, 'no-reporter'>,
  viewport: { width: number; height: number },
): Promise<ViewportReport> {
  return await page.evaluate(
    async ({ base, scenario, viewport }) => {
      return await new Promise<ViewportReport>((resolve, reject) => {
        let frame: HTMLIFrameElement;
        let latest: ViewportReport | undefined;
        const timeout = window.setTimeout(() => {
          window.removeEventListener('message', onMessage);
          reject(new Error(`timed out waiting for ${scenario} quality report`));
        }, 8_000);
        // The reporter posts at 0/250/1500ms and, like the dashboard, the
        // latest report wins: an early post can predate settled layout
        // (seen on WebKit). Collect past the 1500ms post, then resolve.
        const settle = () => {
          window.clearTimeout(timeout);
          window.removeEventListener('message', onMessage);
          frame.remove();
          resolve(latest as ViewportReport);
        };
        const onMessage = (event: MessageEvent) => {
          const data = event.data as ViewportReport | null;
          if (
            !data ||
            data.type !== 'fas:quality' ||
            !frame ||
            event.source !== frame.contentWindow
          )
            return;
          if (!latest) window.setTimeout(settle, 1_600);
          latest = data;
        };
        window.addEventListener('message', onMessage);
        frame = document.createElement('iframe');
        frame.width = String(viewport.width);
        frame.height = String(viewport.height);
        frame.src = `${base}/?scenario=${encodeURIComponent(scenario)}`;
        document.body.append(frame);
      });
    },
    { base: FIXTURE_BASE, scenario: id, viewport },
  );
}

test('cooperating fixture scenarios post browser reports under production CSP', async ({
  page,
}) => {
  // Nine scenarios × the reporter's ~1.6s settle window.
  test.setTimeout(60_000);
  // The fixture only allows same-origin framing (frame-ancestors 'self'), so
  // the parent must share its origin. This blank page stands in for the
  // /quality dashboard; the framed fixture keeps its real production headers.
  const parentUrl = `${FIXTURE_ORIGIN}/__e2e-quality-parent`;
  await page.route(parentUrl, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>parent</title>' }),
  );
  await page.goto(parentUrl);
  const cases: Array<{
    id: Exclude<ScenarioId, 'no-reporter'>;
    viewport: { width: number; height: number };
    verify: (report: ViewportReport) => void;
  }> = [
    {
      id: 'fits',
      viewport: { width: 393, height: 852 },
      verify: (r) => expect(r.document.scrollsX).toBe(false),
    },
    {
      id: 'scroll-x',
      viewport: { width: 393, height: 852 },
      verify: (r) => expect(r.document.scrollsX).toBe(true),
    },
    {
      id: 'scroll-y',
      viewport: { width: 393, height: 852 },
      verify: (r) => expect(r.document.scrollsY).toBe(true),
    },
    {
      id: 'clip-inner',
      viewport: { width: 393, height: 852 },
      verify: (r) => expect(r.clipping.some((c) => c.clipsX)).toBe(true),
    },
    {
      id: 'clip-inner-y',
      viewport: { width: 393, height: 852 },
      verify: (r) => expect(r.clipping.some((c) => c.clipsY)).toBe(true),
    },
    {
      id: 'vh-bug',
      viewport: { width: 393, height: 852 },
      verify: (r) => expect(r.type).toBe('fas:quality'),
    },
    {
      id: 'gap-mid',
      viewport: { width: 600, height: 800 },
      verify: (r) => expect(r.document.scrollsX).toBe(true),
    },
    {
      id: 'landscape-only-bad',
      viewport: { width: 852, height: 393 },
      verify: (r) => expect(r.document.scrollsX).toBe(true),
    },
    {
      id: 'large-scrollwidth-fp',
      viewport: { width: 393, height: 852 },
      verify: (r) => expect(r.clipping).toEqual([]),
    },
  ];

  for (const item of cases) {
    const report = await reportFromFrame(page, item.id, item.viewport);
    expect(report.type, `${item.id} must identify itself as a quality report`).toBe('fas:quality');
    item.verify(report);
  }
});

/**
 * Regression for #133: the suite used to fetch the reporter from esm.sh at
 * runtime, so a CDN outage failed every scenario. Prove that the external
 * network really is unavailable here and that the fixture still reports.
 */
test('fixture reports with external network unavailable', async ({ page }) => {
  await page.goto(`${FIXTURE_BASE}/?scenario=fits`, { waitUntil: 'networkidle' });
  // Same CSP-allowed CDN, different module: must not be reachable.
  const external = await page.evaluate(() =>
    import('https://esm.sh/@freeappstore/quality@0.1.1').then(
      () => 'reachable',
      () => 'unreachable',
    ),
  );
  expect(external, 'external network must be unavailable in this suite').toBe('unreachable');

  const s = await snapshotAt(page, 'fits', { width: 393, height: 852 });
  expect(s.type).toBe('fas:quality');
  expect(s.document.scrollsX).toBe(false);
});

/**
 * Cross-check the local CANONICAL_SCENARIOS list against the deployed
 * fixture index page. If the fixture HTML adds a scenario without an
 * update here, the scrape returns an unknown id and this test fails
 * loudly, naming the missing id. Runs before the in-process coverage
 * guard so the failure surface is "fixture changed, your tests are
 * stale" — a more actionable message than "your local test list is
 * inconsistent."
 */
test('fixture index lists exactly CANONICAL_SCENARIOS', async ({ page }) => {
  await page.goto(`${FIXTURE_BASE}/`, { waitUntil: 'networkidle' });
  const liveIds = await page.$$eval('a[href*="scenario="]', (anchors) =>
    anchors
      .map((a) => {
        const href = (a as HTMLAnchorElement).href;
        const m = /[?&]scenario=([^&]+)/.exec(href);
        return m ? decodeURIComponent(m[1]!) : '';
      })
      .filter(Boolean),
  );
  // Sort for stable diff messaging.
  expect(new Set(liveIds), 'fixture page exposes a different scenario set than this spec').toEqual(
    new Set(CANONICAL_SCENARIOS),
  );
});

test.describe('fixture coverage guard', () => {
  test('every canonical scenario is either live-tested or marked not-live-testable', () => {
    const skipped = new Set(Object.keys(NOT_LIVE_TESTABLE) as ScenarioId[]);
    const covered = new Set<ScenarioId>([...REGISTERED_SCENARIOS, ...skipped]);
    const missing = CANONICAL_SCENARIOS.filter((id) => !covered.has(id));
    expect(
      missing,
      `Fixture scenarios with no live mirror and no NOT_LIVE_TESTABLE entry: ${missing.join(', ')}`,
    ).toEqual([]);
  });

  test('no scenario is double-counted (registered AND marked not-live-testable)', () => {
    const skipped = new Set(Object.keys(NOT_LIVE_TESTABLE) as ScenarioId[]);
    const overlap = [...REGISTERED_SCENARIOS].filter((id) => skipped.has(id));
    expect(overlap, `Scenarios both tested and skipped: ${overlap.join(', ')}`).toEqual([]);
  });

  test('NOT_LIVE_TESTABLE keys are all canonical', () => {
    const canon = new Set<string>(CANONICAL_SCENARIOS);
    const stray = Object.keys(NOT_LIVE_TESTABLE).filter((id) => !canon.has(id));
    expect(stray, `NOT_LIVE_TESTABLE has non-canonical keys: ${stray.join(', ')}`).toEqual([]);
  });
});
