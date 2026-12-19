import { expect, test } from '@playwright/test';

/**
 * Smoke tests for the public storefronts. Catches: storefront down,
 * the build dropped HTML structure we depend on (eg. lost the apps
 * grid), CSS regressions (lost split layout), or registry drift.
 */

test('freeappstore.online homepage renders the apps grid', async ({ page }) => {
  await page.goto('https://freeappstore.online');
  // Apps grid must contain at least one card. If the registry break
  // shipped empty, this fails.
  const cards = page.locator('.app-card');
  await expect(cards.first()).toBeVisible();
  expect(await cards.count()).toBeGreaterThan(5);
  // Detail-page metadata styles must never add padding and divider lines to cards.
  const meta = cards.first().locator('.app-meta');
  expect(await meta.evaluate((el) => getComputedStyle(el).paddingTop)).toBe('0px');
  expect(await meta.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe('0px');
  // Favourites add a third row with a 44px touch target (#862). Cards may
  // grow with their content; check that their content fits instead of pinning
  // a height from before that control existed (#988).
  const favourite = cards.first().locator('.shortcut-star');
  await expect(favourite).toBeVisible();
  const favouriteBox = await favourite.boundingBox();
  expect(favouriteBox?.width).toBeGreaterThanOrEqual(44);
  expect(favouriteBox?.height).toBeGreaterThanOrEqual(44);
  const overflowing = await cards.first().evaluate((card) => {
    const bounds = card.getBoundingClientRect();
    return Array.from(
      card.querySelectorAll('.app-icon, .app-name, .app-meta, .shortcut-star, .vote-btn, .app-cta'),
    )
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return (
          rect.left < bounds.left - 1 ||
          rect.right > bounds.right + 1 ||
          rect.top < bounds.top - 1 ||
          rect.bottom > bounds.bottom + 1
        );
      })
      .map((element) => element.className);
  });
  expect(overflowing).toEqual([]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    ),
  ).toBe(true);
  await expect(page.locator('#previewPane')).toBeHidden();

  // The footer must remain in normal flow, including at the mobile breakpoint.
  const footer = page.getByRole('navigation', { name: 'Footer', exact: true });
  expect(await footer.evaluate((el) => getComputedStyle(el).position)).toBe('static');
  await footer.scrollIntoViewIfNeeded();
  await expect(footer.getByRole('link', { name: 'Developer resources' })).toBeInViewport();
});

test('desktop app preview opens on selection and close restores the catalogue', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Mobile cards navigate to app details.');
  await page.goto('https://freeappstore.online');
  const card = page.locator('#apps-grid .app-card').first();
  await card.focus();
  await card.press('Enter');
  await expect(page.locator('#previewPane')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open in new tab', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close preview', exact: true }).click();
  await expect(page.locator('#previewPane')).toBeHidden();
  await expect(card).toBeFocused();
  expect(new URL(page.url()).searchParams.has('app')).toBe(false);
});

test('freegamestore.online homepage renders the games grid', async ({ page }) => {
  await page.goto('https://freegamestore.online');
  const cards = page.locator('.app-card');
  await expect(cards.first()).toBeVisible();
  expect(await cards.count()).toBeGreaterThan(5);
});

/** Listing id + configured preview URL from a catalogue card. */
async function readCard(card) {
  const id =
    (await card.getAttribute('data-id')) ||
    (await card.getAttribute('data-about'))?.match(/^\/apps\/([^/]+)\/?$/)?.[1];
  // The Open CTA href is the registry appUrl, which can be a custom
  // hostname (Yi: id=hanzi-associations, preview=https://yi.freeappstore.online).
  const previewUrl = await card.locator('a.app-cta').getAttribute('href');
  if (!id) throw new Error('Storefront app card has no app id');
  if (!previewUrl) throw new Error(`Storefront app card ${id} has no preview URL on .app-cta`);
  return { id, previewUrl };
}

/**
 * Detail page checks. Listing layout, Launch and Recent updates apply to every
 * device. The embedded preview is desktop-only (#1067): phones keep it hidden
 * and never load the app, and Launch works without it (#1066).
 */
async function expectDetailPreview(page, { id, previewUrl }, isMobile: boolean) {
  await page.goto(`https://freeappstore.online/apps/${id}`);
  await expect(page.locator('.app-split')).toBeVisible();
  await expect(page.locator('.app-split-info')).toBeVisible();

  // Launch opens the exact configured app URL; it is only inspected, never followed.
  const launch = page.locator('.app-launch-actions a.app-cta');
  await expect(launch).toBeVisible();
  await expect(launch).toHaveAttribute('href', previewUrl);

  const iframe = page.locator('.phone-frame iframe');
  if (isMobile) {
    await expect(page.locator('.app-split-phone')).toBeHidden();
    await expect(iframe).toBeHidden();
    await expect(iframe).not.toHaveAttribute('src', /.*/);
    const appOrigin = new URL(previewUrl).origin;
    const appFrames = page.frames().filter((frame) => frame.url().startsWith(appOrigin));
    expect(appFrames.map((frame) => frame.url())).toEqual([]);
  } else {
    await expect(page.locator('.app-split-phone')).toBeVisible();
    await expect(iframe).toBeVisible();
    await expect(iframe).toHaveAttribute('src', previewUrl);
  }

  await expect(page.getByRole('heading', { name: 'Recent updates' })).toBeVisible();
}

test('an app detail page has the modern layout: split + phone-frame + history', async ({
  page,
  isMobile,
}) => {
  // Pick whatever app is currently listed rather than hardcoding one —
  // apps get delisted (the old hardcoded `tip` now 404s), but the storefront
  // detail *template* is what we're actually testing. Take the id from the
  // card metadata rather than an inner link: cards may contain relative
  // quality-badge links before their app-launch CTA.
  //
  // Preview host comes from the card CTA (configured appUrl), not from
  // synthesizing `${id}.freeappstore.online` (#333).
  await page.goto('https://freeappstore.online');
  const { id, previewUrl } = await readCard(page.locator('.app-card').first());
  await expectDetailPreview(page, { id, previewUrl }, isMobile);
});

test('an ordinary app detail preview uses <app-id>.freeappstore.online', async ({
  page,
  isMobile,
}) => {
  await page.goto('https://freeappstore.online');
  const match = await page.evaluate(() => {
    for (const card of document.querySelectorAll('.app-card')) {
      const id = card.getAttribute('data-id');
      const href = card.querySelector('a.app-cta')?.getAttribute('href');
      if (!id || !href) continue;
      try {
        if (new URL(href).hostname === `${id}.freeappstore.online`) {
          return { id, previewUrl: href };
        }
      } catch {
        // skip malformed hrefs
      }
    }
    return null;
  });
  if (!match) {
    throw new Error(
      'No storefront card uses the standard <app-id>.freeappstore.online preview host',
    );
  }
  await expectDetailPreview(page, match, isMobile);
});
