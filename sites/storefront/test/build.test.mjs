/**
 * Smoke test for build.js — verifies the storefront builder writes a
 * complete and XSS-safe index.html. Runs with Node's built-in test
 * runner so we don't add a vitest/jest dependency.
 *
 *   node --test test/build.test.mjs
 *   # or
 *   npm test
 *
 * Strategy: copy registry.json into a temp file, append a malicious
 * fixture app whose `description` contains a raw <script> payload, point
 * build.js at the temp registry + a temp dist dir via env vars, then
 * inspect the produced index.html and per-app detail page.
 *
 * The build hits external APIs (GitHub, freeappstore.online audit
 * endpoint, manifest.json per app) — all those calls degrade gracefully
 * to "no data" on failure, so the test runs cleanly offline / in CI.
 */

import { test } from "node:test";
import discovery from "../lib/discovery.cjs";
import listingDates from "../lib/listing-dates.cjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(__filename), "..");
const BUILD_JS = join(REPO_ROOT, "build.js");
const REAL_REGISTRY = join(REPO_ROOT, "registry.json");

const XSS_PAYLOAD = "<script>alert(1)</script>";
const FIXTURE_ID = "xss-fixture";

function runBuild({ withQualityScores = false, withStalePages = false, discoveryStatus, extraApps = [] } = {}) {
  // Use a unique temp dir per run so parallel test invocations don't
  // collide. The temp dir is cleaned up after each test below.
  const tmp = mkdtempSync(join(tmpdir(), "fas-build-test-"));
  const tmpRegistry = join(tmp, "registry.json");
  const tmpDist = join(tmp, "dist");

  // Append the XSS fixture to a COPY of the real registry. We keep all
  // the real apps so the "every app id appears in index.html" assertion
  // is meaningful (not just covering the fixture).
  const realRegistry = JSON.parse(readFileSync(REAL_REGISTRY, "utf8"));
  // appUrl must match the validator's `https://*.freeappstore.online` rule
  // — use a fake subdomain. id has only lowercase + dashes so it passes
  // the ID_RE shape check.
  realRegistry.apps.push({
    id: "xss-fixture",
    name: "XSS Fixture",
    category: "learning",
    icon: "&#9888;",
    iconBg: "#fee2e2",
    description: XSS_PAYLOAD,
    requiresAuth: true,
    appUrl: "https://xss-fixture.freeappstore.online",
    repo: "freeappstore-online/xss-fixture",
    cfProject: "xss-fixture",
    type: "standalone",
    developer: "FreeAppStore",
  });
  if (discoveryStatus) realRegistry.apps.push({ id: 'first-deploy-fixture', name: 'First Deploy Fixture', category: 'utilities', appUrl: 'https://first-deploy-fixture.freeappstore.online/', repo: 'freeappstore-online/first-deploy-fixture', discoveryStatus });
  realRegistry.apps.push(...extraApps);
  writeFileSync(tmpRegistry, JSON.stringify(realRegistry, null, 2));
  if (withQualityScores) {
    mkdirSync(join(tmpDist, "quality"), { recursive: true });
    writeFileSync(
      join(tmpDist, "quality", "scores.json"),
      JSON.stringify(Object.fromEntries(realRegistry.apps.map((app) => [app.id, { score: 95, grade: "A" }])), null, 2),
    );
  }

  if (withStalePages) {
    for (const directory of ["apps", "u"]) {
      mkdirSync(join(tmpDist, directory), { recursive: true });
      writeFileSync(join(tmpDist, directory, "withdrawn.html"), "Stale public listing");
    }
  }

  // Network calls inside build.js all degrade gracefully on failure;
  // both streams are suppressed so the test output stays readable
  // regardless of GitHub API rate-limit chatter. Build is ~5–10s wall
  // time when the GitHub API is reachable, faster when failures degrade
  // immediately to the cache fallback.
  execFileSync(process.execPath, [BUILD_JS], {
    env: {
      ...process.env,
      FAS_REGISTRY_PATH: tmpRegistry,
      FAS_DIST: tmpDist,
    },
    cwd: REPO_ROOT,
    stdio: ["ignore", "ignore", "ignore"],
    timeout: 60_000,
  });

  return { tmp, tmpDist, registry: { ...realRegistry, apps: realRegistry.apps.filter(discovery.isPublicListing) } };
}

test('designated monitoring fixtures stay registered but produce no public listing or fixture-only creator page', () => {
  const source = JSON.parse(readFileSync(REAL_REGISTRY, 'utf8'));
  const fixture = source.apps.find(app => app.id === 'smoke-sandbox');
  assert.ok(fixture, 'operational registry entry must remain');
  assert.equal(fixture.creatorGithub, 'serge-the-dev');
  const { tmp, tmpDist } = runBuild();
  try {
    for (const file of ['index.html', 'registry.json', 'sitemap.xml', 'creators.html']) {
      const output = readFileSync(join(tmpDist, file), 'utf8');
      assert.ok(!output.includes('smoke-sandbox'), file);
      assert.ok(!output.includes('/u/serge-the-dev'), file);
    }
    assert.ok(!readdirSync(join(tmpDist, 'apps')).includes('smoke-sandbox.html'));
    assert.ok(!readdirSync(join(tmpDist, 'u')).includes('serge-the-dev.html'));
    assert.ok(readFileSync(join(tmpDist, 'index.html'), 'utf8').includes('data-about="/apps/music"'));
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("build.js writes every public app without ratings and with Last updated timestamps", () => {
  const { tmp, tmpDist, registry } = runBuild({ withQualityScores: true });
  try {
    const indexHtml = readFileSync(join(tmpDist, "index.html"), "utf8");
    assert.match(indexHtml, /data-sort="updated"[^>]*>Last updated<\/button>/);
    assert.doesNotMatch(indexHtml, /data-sort="popular"|Most popular|class="vote-btn"|class="vote-count"|quality-badge|Code quality:/);
    const qualityPage = readFileSync(join(tmpDist, "quality.html"), "utf8");
    assert.match(qualityPage, /class="q-card"/);
    assert.match(qualityPage, /95\/100/);
    const historyCache = JSON.parse(readFileSync(join(REPO_ROOT, "data", "commit-history.json"), "utf8"));
    const { lastUpdated } = listingDates;
    for (const app of registry.apps) {
      const updated = lastUpdated(historyCache[app.repo]);
      if (updated) {
        const openingTag = indexHtml.match(new RegExp(`<div class="app-card compact"[^>]*data-id="${app.id}"[^>]*>`))?.[0];
        assert.ok(openingTag?.includes(`data-updated="${updated}"`), `${app.id}: update date matches app history`);
      }
      const detail = readFileSync(join(tmpDist, "apps", `${app.id}.html`), "utf8");
      assert.doesNotMatch(detail, /id="rating-section"|id="rate-vote"|id="vote-count"|Code quality:/);
      assert.ok(
        indexHtml.includes(`data-about="/apps/${app.id}"`),
        `index.html is missing app id "${app.id}"`,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("built pages provide the shared skip link and focusable main destination", () => {
  const { tmp, tmpDist, registry } = runBuild();
  try {
    const pages = [
      join(tmpDist, "index.html"),
      join(tmpDist, "profile.html"),
      join(tmpDist, "quality.html"),
      join(tmpDist, "ai", "codex.html"),
      join(tmpDist, "apps", `${registry.apps[0].id}.html`),
      join(tmpDist, "u", `${registry.apps.find((app) => app.creatorGithub)?.creatorGithub}.html`),
    ];
    for (const page of pages) {
      const html = readFileSync(page, "utf8");
      assert.match(html, /class="skip-link" href="#main-content"/, `${page} needs the skip link`);
      assert.match(html, /<main\b[^>]*id="main-content"[^>]*tabindex="-1"/, `${page} needs a focusable main target`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("build.js escapes <script> payloads in app descriptions", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    // Detail page is where `description` is rendered — that's the page
    // an attacker would target if the field weren't escaped.
    const detailHtml = readFileSync(
      join(tmpDist, "apps", `${FIXTURE_ID}.html`),
      "utf8",
    );
    assert.match(detailHtml, /label">Account<\/div>\s*<div class="value">Required/,
      "the detail page must honor the registry's requiresAuth flag");
    assert.doesNotMatch(detailHtml, /collects zero data|Nothing leaves your browser/,
      "app listings cannot promise that connected data never leaves the browser");

    // The literal escaped form must appear …
    assert.ok(
      detailHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"),
      "expected escaped <script> payload in detail page; got:\n" +
        detailHtml.slice(0, 500),
    );

    // … and the raw executable form must NOT.
    assert.ok(
      !detailHtml.includes(XSS_PAYLOAD),
      "raw <script>alert(1)</script> leaked unescaped into detail page",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// Helper: run build.js with a doctored registry, return {ok, stderr}.
function runBuildWithRegistry(apps) {
  const tmp = mkdtempSync(join(tmpdir(), "fas-build-validator-"));
  const tmpRegistry = join(tmp, "registry.json");
  const tmpDist = join(tmp, "dist");
  writeFileSync(tmpRegistry, JSON.stringify({ apps }, null, 2));
  try {
    execFileSync(process.execPath, [BUILD_JS], {
      env: { ...process.env, FAS_REGISTRY_PATH: tmpRegistry, FAS_DIST: tmpDist },
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
    return { ok: true, stderr: "", tmp };
  } catch (err) {
    return {
      ok: false,
      stderr: (err.stderr && err.stderr.toString()) || err.message,
      tmp,
    };
  }
}

const VALID_APP = {
  id: "valid-app",
  name: "Valid",
  category: "learning",
  icon: "&#9728;",
  iconBg: "#eff6ff",
  description: "ok",
  appUrl: "https://valid.freeappstore.online",
  repo: "freeappstore-online/valid",
  cfProject: "valid",
  type: "standalone",
  developer: "FreeAppStore",
};

test("validator rejects non-https / wrong-host appUrl", () => {
  const { ok, stderr, tmp } = runBuildWithRegistry([
    { ...VALID_APP, appUrl: "https://evil.example.com" },
  ]);
  try {
    assert.equal(ok, false, "build should have failed");
    assert.match(stderr, /appUrl must be https:\/\/\*\.freeappstore\.online/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("validator rejects bad iconBg (not a #hex color)", () => {
  const { ok, stderr, tmp } = runBuildWithRegistry([
    { ...VALID_APP, iconBg: "red; background: url(javascript:alert(1))" },
  ]);
  try {
    assert.equal(ok, false);
    assert.match(stderr, /iconBg must be a #hex color/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("validator rejects bad id (uppercase / spaces / dots)", () => {
  for (const badId of ["UPPER", "two words", "dot.sep", ""]) {
    const { ok, tmp } = runBuildWithRegistry([{ ...VALID_APP, id: badId }]);
    try {
      assert.equal(ok, false, `id="${badId}" should have been rejected`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("no inline onerror= attributes survive the build (data-letter pattern)", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    const indexHtml = readFileSync(join(tmpDist, "index.html"), "utf8");
    assert.ok(
      !/\sonerror\s*=/i.test(indexHtml),
      "index.html still emits inline onerror= — the data-letter refactor regressed",
    );
    // data-letter attribute should be present on every app-icon
    assert.ok(
      /<div class="app-icon" data-letter="/.test(indexHtml),
      "expected at least one .app-icon with a data-letter attribute",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("cards have no inline style attribute; iconBg lives in card-styles.css", () => {
  const { tmp, tmpDist, registry } = runBuild();
  try {
    const indexHtml = readFileSync(join(tmpDist, "index.html"), "utf8");
    // No `style=` on the `.app-icon` div inside cards — the registry-driven
    // attack surface for inline styles is closed.
    assert.ok(
      !/<div class="app-icon" data-letter="[^"]*" style=/.test(indexHtml),
      "inline style= leaked onto .app-icon — registry → DOM inline-style vector is open",
    );
    // The generated card stylesheet is content-addressed and has a rule per app.
    const cardStylesHref = indexHtml.match(/href="\/(card-styles\.[a-f0-9]{10}\.css)"/);
    assert.ok(cardStylesHref, "index.html must reference a fingerprinted card stylesheet");
    const css = readFileSync(join(tmpDist, cardStylesHref[1]), "utf8");
    for (const app of registry.apps) {
      assert.ok(
        css.includes(`.app-card[data-id="${app.id}"] .app-icon`),
        `card-styles.css missing rule for id "${app.id}"`,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("build ships the advertised capability pages and external analytics CSS", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    assert.ok(readFileSync(join(tmpDist, "capabilities.html"), "utf8").includes("Platform Capabilities"));
    assert.ok(readFileSync(join(tmpDist, "browser-apis.html"), "utf8").includes("Browser APIs"));
    const indexHtml = readFileSync(join(tmpDist, "index.html"), "utf8");
    assert.ok(indexHtml.includes('href="/build-with-ai#resources"'), "footer must link to a shipped developer resource page");
    assert.ok(!indexHtml.includes('id="resources"'), "the technical directory belongs on the developer guide");
    const guideHtml = readFileSync(join(tmpDist, "build-with-ai.html"), "utf8");
    assert.ok(guideHtml.includes('id="resources"'), "developer resource link must have a destination");
    assert.ok(guideHtml.includes('https://api.freeappstore.online'), "the technical directory must remain available");
    const analyticsHtml = readFileSync(join(tmpDist, "analytics.html"), "utf8");
    const stylesheet = analyticsHtml.match(/href="\/(style\.[a-f0-9]{10}\.css)"/);
    assert.ok(stylesheet, "analytics must reference the fingerprinted external stylesheet");
    const css = readFileSync(join(tmpDist, stylesheet[1]), "utf8");
    assert.match(css, /\.a-section\s*\{/);
    assert.match(css, /\.a-diag-foot\s*\{/);
    assert.doesNotMatch(analyticsHtml, /<style\b/i, "analytics CSS must remain CSP-compatible and external");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("quality dashboard keeps canonical report routes while app listings hide ratings", () => {
  const { tmp, tmpDist, registry } = runBuild({ withQualityScores: true });
  try {
    const expected = `/quality?app=${registry.apps[0].id}&amp;store=apps`;
    const indexHtml = readFileSync(join(tmpDist, "index.html"), "utf8");
    const qualityHtml = readFileSync(join(tmpDist, "quality.html"), "utf8");
    const detailHtml = readFileSync(join(tmpDist, "apps", `${registry.apps[0].id}.html`), "utf8");
    assert.ok(qualityHtml.includes(expected), `missing canonical quality detail link: ${expected}`);
    for (const html of [indexHtml, detailHtml]) {
      assert.ok(!html.includes(expected), "app listings must hide per-app quality rating links");
    }
    for (const html of [indexHtml, qualityHtml, detailHtml]) {
      assert.ok(!html.includes(`/quality/${registry.apps[0].id}/`), "legacy quality route was emitted");
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// All CSP / security-header assertions read dist/_headers — the single
// HTTP-header source of truth. The <meta http-equiv> tag was removed in the
// "headers-only CSP" pass so we no longer test for it.
function readHeadersCsp(tmpDist) {
  const headers = readFileSync(join(tmpDist, "_headers"), "utf8");
  const line = (headers.match(/Content-Security-Policy:\s*([^\n]+)/) || [])[1] || '';
  return { headers, csp: line };
}

test("_headers ships X-Frame-Options DENY + frame-ancestors 'none' + HSTS + COOP", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    const { headers, csp } = readHeadersCsp(tmpDist);
    assert.match(headers, /X-Frame-Options:\s*DENY/);
    assert.match(headers, /Strict-Transport-Security:\s*max-age=31536000/);
    assert.match(headers, /Cross-Origin-Opener-Policy:\s*same-origin/);
    assert.match(headers, /Referrer-Policy:\s*strict-origin-when-cross-origin/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /upgrade-insecure-requests/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("style-src is locked (no 'unsafe-inline'), index.html has zero inline style=", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    const { csp } = readHeadersCsp(tmpDist);
    const styleSrc = (csp.match(/style-src[^;]*/) || [''])[0];
    assert.ok(!styleSrc.includes("'unsafe-inline'"), `style-src still has 'unsafe-inline': ${styleSrc}`);
    const bodyHtml = readFileSync(join(tmpDist, "index.html"), "utf8").replace(/<head>[\s\S]*?<\/head>/, '');
    assert.ok(!/\sstyle="/.test(bodyHtml), `inline style= survived in body — would break locked-down CSP`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// Every page that ships under the site-wide CSP must be CSP-clean: no inline
// <style> blocks, no style="..." attrs, no executable inline <script>, no
// on*= event handlers. The site-wide CSP (`/*` rule in dist/_headers)
// whitelists ONE inline-script hash (the theme bootstrap in
// templates/index.html); everything else is blocked. Any violation silently
// breaks the page — unstyled hero, dead handlers, missing layout.
//
// This was the freeappstore.pages.dev/get-started regression on 2026-05-21:
// c2c28a2 locked down the CSP but only refactored the index template,
// leaving 9 other static pages broken. The fix on 2026-05-21 also covered
// apps/*.html detail pages (also under the same /* CSP scope, despite the
// commit message claiming otherwise).
//
// We auto-discover every .html in dist (root + apps/) so adding a new page
// without making it CSP-clean fails CI immediately — no manual list to keep
// in sync.
test("every shipped .html is CSP-clean (no inline style/script/on*=)", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    const pages = [
      ...readdirSync(tmpDist)
        .filter((f) => f.endsWith(".html"))
        .map((f) => f),
      ...readdirSync(join(tmpDist, "apps"))
        .filter((f) => f.endsWith(".html"))
        .map((f) => join("apps", f)),
    ];
    // Sanity: we expect at least the 10 top-level pages + N detail pages.
    assert.ok(
      pages.length >= 11,
      `expected at least 11 .html pages in dist, got ${pages.length}`,
    );
    for (const page of pages) {
      const html = readFileSync(join(tmpDist, page), "utf8");
      const body = html.replace(/<head>[\s\S]*?<\/head>/, "");

      // Rule 1: no inline style="..." attribute anywhere in body.
      assert.ok(
        !/\sstyle="/.test(body),
        `${page}: inline style= survived in body — CSP style-src 'self' would block it`,
      );

      // Rule 2: no inline <style>...</style> block anywhere in body. (The
      // index template historically had a tiny CSP <meta> + theme block in
      // head — those are head-scoped and the head-script is hash-whitelisted,
      // so we only enforce on body.)
      assert.ok(
        !/<style[\s>]/i.test(body),
        `${page}: inline <style> block survived in body — CSP style-src 'self' would block it`,
      );

      // Rule 3: no executable inline <script>...</script> blocks anywhere in
      // body. (Head may contain the single whitelisted bootstrap in
      // index.html; that's covered by the hash check in the dedicated
      // script-src test.) `<script type="application/json">` JSON islands are
      // fine — CSP `script-src` doesn't apply to non-JS MIME types because
      // browsers treat them as inert data, not code.
      const inlineScriptTags = body.match(/<script\b[^>]*>/gi) || [];
      const executableInline = inlineScriptTags.filter((tag) => {
        if (/\ssrc\s*=/i.test(tag)) return false; // external script, fine
        const typeMatch = tag.match(/\stype\s*=\s*["']([^"']+)["']/i);
        if (!typeMatch) return true; // no type = JS by default = executable
        const t = typeMatch[1].trim().toLowerCase();
        // "module" and "text/javascript" are executable; everything else
        // (application/json, application/ld+json, importmap, speculationrules)
        // is treated as data and not subject to script-src.
        return t === "module" || t === "text/javascript" || t === "";
      });
      assert.equal(
        executableInline.length,
        0,
        `${page}: executable inline <script> survived in body (${executableInline.join(", ")}) — would fail CSP script-src hash check`,
      );

      // Rule 4: no on*= event handler attributes. These are blocked by
      // script-src without 'unsafe-inline' (or 'unsafe-hashes' for the
      // attribute-handler subset). Match a real handler (on followed by an
      // ASCII letter and =) to avoid false hits on legit attrs like
      // `crossorigin="..."`.
      // Strip <pre>/<code> blocks first — JSX code examples like
      // `<button onClick={...}>` are text, not executable DOM attributes.
      const bodyNoCode = body.replace(/<pre[\s>][\s\S]*?<\/pre>/gi, '').replace(/<code[\s>][\s\S]*?<\/code>/gi, '');
      const onMatch = bodyNoCode.match(/\son[a-z]+\s*=/i);
      assert.ok(
        !onMatch,
        `${page}: inline event handler ${onMatch?.[0]?.trim()} survived — would be blocked by CSP`,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("script-src has sha256 hash, no 'unsafe-inline', no build-time hosts", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    const { csp } = readHeadersCsp(tmpDist);
    const scriptSrc = (csp.match(/script-src[^;]*/) || [''])[0];
    assert.ok(scriptSrc.includes("'sha256-"), `script-src must include a sha256 hash; got: ${scriptSrc}`);
    assert.ok(!scriptSrc.includes("'unsafe-inline'"), `script-src must not include 'unsafe-inline'; got: ${scriptSrc}`);
    assert.ok(!csp.includes("raw.githubusercontent.com"), "raw.githubusercontent.com leaked into runtime CSP");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("img-src and connect-src allowlist specific hostnames (no broad https:)", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    const { csp } = readHeadersCsp(tmpDist);
    const imgSrc = (csp.match(/img-src[^;]*/) || [''])[0];
    assert.ok(!/https:\s*[;\s]/.test(imgSrc), `img-src should not allow blanket https:; got: ${imgSrc}`);
    assert.ok(imgSrc.includes('freeappstore.online'), `img-src missing primary store: ${imgSrc}`);
    const connectSrc = (csp.match(/connect-src[^;]*/) || [''])[0];
    assert.ok(connectSrc.includes('api.freeappstore.online'), `connect-src missing api: ${connectSrc}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("CSP reporting is wired (report-to + Reporting-Endpoints + handler file)", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    const { headers, csp } = readHeadersCsp(tmpDist);
    assert.match(csp, /report-to csp-endpoint/);
    assert.match(csp, /report-uri \/v1\/csp-report/); // back-compat
    assert.match(headers, /Reporting-Endpoints: csp-endpoint="\/v1\/csp-report"/);
    // The handler file must exist in the repo so wrangler bundles it.
    assert.ok(
      readFileSync(join(REPO_ROOT, "functions/v1/csp-report.js"), "utf8").includes("onRequestPost"),
      "functions/v1/csp-report.js missing or wrong shape",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("every local <script src> has a valid SRI integrity attribute", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    const indexHtml = readFileSync(join(tmpDist, "index.html"), "utf8");
    // Find each local <script src="/...js"> (with optional ?v=<hash>) and confirm
    // it has integrity="sha256-...". The ?v= query param is added by build.js for
    // content-addressed cache-busting; the regex must accept it.
    const localScripts = indexHtml.match(/<script\s+src="\/[^"]+\.js[^"]*"[^>]*>/g) || [];
    assert.ok(localScripts.length >= 2, `expected at least 2 local script tags, found ${localScripts.length}`);
    for (const tag of localScripts) {
      assert.match(tag, /integrity="sha256-[A-Za-z0-9+/=]+"/, `<script> missing integrity: ${tag}`);
    }
    // No leftover {{SRI_*}} placeholders.
    assert.ok(!/{{SRI_[A-Z_]+}}/.test(indexHtml), "unsubstituted SRI placeholder in index.html");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("no <meta http-equiv=Content-Security-Policy> in index.html (headers only)", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    const indexHtml = readFileSync(join(tmpDist, "index.html"), "utf8");
    assert.ok(
      !/meta\s+http-equiv="Content-Security-Policy"/i.test(indexHtml),
      "CSP meta tag re-appeared in index.html — headers should be the only source of truth",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("validator rejects duplicate ids and unbounded names", () => {
  // Duplicate id
  let r = runBuildWithRegistry([{ ...VALID_APP }, { ...VALID_APP }]);
  try {
    assert.equal(r.ok, false);
    assert.match(r.stderr, /duplicate id/);
  } finally { rmSync(r.tmp, { recursive: true, force: true }); }
  // 200-char name should be rejected (cap 80)
  r = runBuildWithRegistry([{ ...VALID_APP, name: "x".repeat(200) }]);
  try {
    assert.equal(r.ok, false);
    assert.match(r.stderr, /name must be 1-80 chars/);
  } finally { rmSync(r.tmp, { recursive: true, force: true }); }
  // Control char in name
  r = runBuildWithRegistry([{ ...VALID_APP, name: "evil name" }]);
  try {
    assert.equal(r.ok, false);
    assert.match(r.stderr, /name must be/);
  } finally { rmSync(r.tmp, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// CSP compliance — no inline <style> blocks or style="" attributes in HTML
// ---------------------------------------------------------------------------
test("app cards carry data-name attribute and sort bar includes A→Z button", () => {
  const { tmp, tmpDist, registry } = runBuild();
  try {
    const indexHtml = readFileSync(join(tmpDist, "index.html"), "utf8");
    // Every app card should expose its name via data-name for the A→Z sort.
    for (const app of registry.apps) {
      // The attribute is HTML-escaped, e.g. "Moon &amp; Tides" (#823).
      const escaped = app.name.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&#39;");
      assert.ok(
        indexHtml.includes(`data-name="${escaped}"`),
        `index.html missing data-name="${escaped}" for app "${app.id}"`,
      );
    }
    // The sort bar must contain the A→Z button.
    assert.ok(
      indexHtml.includes('data-sort="az"'),
      'index.html missing data-sort="az" button in sort bar',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("HTML pages must not use inline styles (CSP: style-src self)", () => {
  const htmlFiles = readdirSync(REPO_ROOT)
    .filter((f) => f.endsWith(".html"))
    .map((f) => join(REPO_ROOT, f));
  const docsDir = join(REPO_ROOT, "docs");
  try {
    htmlFiles.push(
      ...readdirSync(docsDir)
        .filter((f) => f.endsWith(".html"))
        .map((f) => join(docsDir, f))
    );
  } catch {}
  const tmplDir = join(REPO_ROOT, "templates");
  try {
    htmlFiles.push(
      ...readdirSync(tmplDir)
        .filter((f) => f.endsWith(".html"))
        .map((f) => join(tmplDir, f))
    );
  } catch {}

  const violations = [];
  for (const file of htmlFiles) {
    const content = readFileSync(file, "utf8");
    const name = file.replace(REPO_ROOT + "/", "");
    if (/<style\b/i.test(content)) {
      violations.push(`${name}: contains <style> block (blocked by CSP style-src 'self')`);
    }
    const withoutJsonLd = content.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g, "");
    const styleAttrs = withoutJsonLd.match(/\bstyle="[^"]+"/g) || [];
    if (styleAttrs.length > 0) {
      violations.push(`${name}: has ${styleAttrs.length} inline style="" attribute(s)`);
    }
  }
  if (violations.length > 0) {
    assert.fail("CSP violations found:\n  " + violations.join("\n  "));
  }
});


test("sitemap identities match built pages and unavailable apps stay out of discovery", () => {
  const { tmp, tmpDist } = runBuild();
  try {
    const xml = readFileSync(join(tmpDist, "sitemap.xml"), "utf8");
    const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
    for (const url of urls) {
      const u = new URL(url);
      if (u.origin !== "https://freeappstore.online" || /\.(txt|md)$/.test(u.pathname)) continue;
      assert.ok(!u.pathname.endsWith(".html"), url);
      const file = u.pathname === "/" ? "index.html" : `${u.pathname.slice(1)}.html`;
      const html = readFileSync(join(tmpDist, file), "utf8");
      assert.ok(html.includes(`<link rel="canonical" href="${url}"`), `${url}: canonical disagrees`);
    }
    const published = JSON.parse(readFileSync(join(tmpDist, "registry.json"), "utf8")).apps;
    for (const id of ["grade-goal", "pulse-stack"]) {
      assert.ok(!published.some(app => app.id === id));
      assert.ok(!xml.includes(`/apps/${id}<`));
      assert.ok(!readFileSync(join(tmpDist, "index.html"), "utf8").includes(`data-id="${id}"`));
    }
    assert.ok(!xml.includes("<lastmod>"));
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});


test("pending discovery is absent from home, detail, embedded search, public registry and sitemap until promoted", () => {
  for (const discoveryStatus of ['pending', 'live']) {
    const { tmp, tmpDist } = runBuild({ discoveryStatus });
    try {
      const eligible = discoveryStatus === 'live';
      const home = readFileSync(join(tmpDist, 'index.html'), 'utf8');
      const publicRegistry = JSON.parse(readFileSync(join(tmpDist, 'registry.json'), 'utf8'));
      const sitemap = readFileSync(join(tmpDist, 'sitemap.xml'), 'utf8');
      assert.equal(home.includes('first-deploy-fixture'), eligible);
      assert.equal(publicRegistry.apps.some(app => app.id === 'first-deploy-fixture'), eligible);
      assert.equal(sitemap.includes('/apps/first-deploy-fixture<'), eligible);
      assert.equal(readdirSync(join(tmpDist, 'apps')).includes('first-deploy-fixture.html'), eligible);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
});

test("reused build output removes withdrawn app and author pages", () => {
  const { tmp, tmpDist } = runBuild({ withStalePages: true });
  try {
    for (const directory of ["apps", "u"]) assert.ok(!readdirSync(join(tmpDist, directory)).includes("withdrawn.html"));
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("registry text with $ replacement patterns is copied verbatim into built pages (#754)", () => {
  const description = "Costs $0, save $$ and $& more; $' and $` too";
  const { tmp, tmpDist } = runBuild({
    extraApps: [{
      id: "dollar-fixture", name: "Dollar $& Fixture", category: "utilities", icon: "&#36;", iconBg: "#fee2e2",
      description, appUrl: "https://dollar-fixture.freeappstore.online", repo: "freeappstore-online/dollar-fixture",
      type: "standalone", developer: "FreeAppStore", creatorGithub: "dollar-dev",
    }],
  });
  try {
    const detail = readFileSync(join(tmpDist, "apps", "dollar-fixture.html"), "utf8");
    assert.ok(detail.includes("Costs $0, save $$ and $&amp; more; $&#39; and $` too"), "description verbatim");
    assert.ok(!detail.includes("{{"), "no template placeholder leaked into the detail page");
    assert.ok(detail.includes("Dollar $&amp; Fixture"));
    const index = readFileSync(join(tmpDist, "index.html"), "utf8");
    assert.ok(index.includes("Dollar $&amp; Fixture"));
    assert.ok(!index.includes("{{"));
    const author = readFileSync(join(tmpDist, "u", "dollar-dev.html"), "utf8");
    assert.ok(author.includes("Dollar $&amp; Fixture"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("creator pages render link cards that work without storefront.js (#752)", () => {
  const { tmp, tmpDist, registry } = runBuild();
  try {
    const authors = [...new Set(registry.apps.map((app) => app.creatorGithub).filter(Boolean))];
    assert.ok(authors.length > 0);
    for (const author of authors) {
      const html = readFileSync(join(tmpDist, "u", `${author}.html`), "utf8");
      assert.ok(!/data-published="\d+"/.test(html), `${author}: data-published is an array index`);
      assert.ok(!html.includes('class="app-card compact" role="button"'), `${author}: button card without storefront.js`);
      assert.ok(!html.includes('class="vote-btn"'), `${author}: vote button without storefront.js`);
      for (const app of registry.apps.filter((a) => a.creatorGithub === author)) {
        assert.ok(html.includes(`<a class="app-card compact" href="/apps/${app.id}"`), `${author}: ${app.id} card links to its page`);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
