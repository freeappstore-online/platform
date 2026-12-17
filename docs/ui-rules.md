# UI rules

Rules for every FreeAppStore app, in four sections. Each rule says what to do, why,
and how to verify it. They come from bugs that shipped in real apps; follow them
while building, not after. Component details live in [ui.md](ui.md); the test
recipe in [app-verification.md](app-verification.md).

**Checked** means `fas screencheck` (or `fas check` for static rules) reports a
finding for it; see [cli.md](cli.md#fas-screencheck) for which findings fail the run.
Everything else you verify by hand. Where a rule is guidance, it says so.

Test at 320×640 and 390×844 (phones), 844×390 (landscape phone, touch) and
1280×800 (desktop), each at the default and the Huge text size (175%).

## Small-phone UI checklist

Use this checklist for phone layouts, especially at 320–390 CSS px in portrait.
Also check the same workflow on a phone in landscape. This section does not set
tablet or desktop layout requirements. The rules below it still apply.

- **Required outcomes:** core supported tasks work from the Home Screen and in the
  browser; controls stay readable and reachable at normal and enlarged text;
  persistent bars stay put without hiding content.
- **Recommended defaults:** start with the task, make primary destinations one tap
  away, and keep labels concise. The examples and recipes show ways to meet
  those outcomes, not the only approved layouts.
- **App-owned choices:** navigation placement, visual style, typography, screen
  composition, and custom frames. Aim for a UI that feels at home on a phone,
  not one that copies the look of a native app.

- **Reflow, don't shrink the interface to fit.** Don't force a smaller root font
  size or scale the app as a workaround for a narrow screen. Stack panels, wrap
  controls, or move secondary tools into a labelled menu. Let reading text follow
  the user's text-size setting. For example, put mixer controls on a second row
  rather than shrinking every label and control to fit on one line.
- **Prefer one-tap access to the main sections.** With two or three primary
  sections, start with direct navigation rather than a hamburger. A labelled
  overflow menu is optional and useful for secondary destinations.
- **Use recognizable icons and labels that fit.** Icon-only is a compact option
  when the meaning is clear. Keep a short visible label when it helps people
  understand the destination, including on small phones. Keep accessible names,
  a visible selected state, and 44 × 44 CSS px touch targets either way.
- **Choose top, bottom, or both.** Use a top bar, a bottom bar, or both when
  each has a distinct job, such as top-level actions above and primary
  destinations below. Don't duplicate the same navigation in both bars.
- **Keep the main task obvious.** Give the primary action a clear label and keep
  it reachable. Collapse optional details before hiding core actions. Preserve
  in-progress work, such as a playing mix, when the user switches tabs or goes back.
- **Let content scroll, not the controls people need to operate it.** Essential
  screen-wide controls are directly reachable when the screen opens and while
  browsing long content. For example, keep Search and Filter reachable on a song
  list, or Play/Pause and Stop on a player, without scrolling back through items.
  A compact toolbar, a persistent action, or a clearly labelled one-tap panel
  can meet this rule; a fixed bar is not mandatory. Item actions stay beside the
  item, and long forms and optional settings may scroll or use steps. If controls
  compete for space, group secondary actions or split the workflow rather than
  shrinking text or touch targets.

  **Why this needs a deliberate check:** in normal HTML layout, block content
  stacks and the document grows vertically. If the screen-wide toolbar is just
  another block in that flow, it scrolls away with the content. An installed PWA
  does not change this by itself. Decide which region scrolls and how essential
  actions stay available; the [installed PWA layout recipe](#installed-phone-pwa-stable-app-bars)
  gives one option.

  **Verify by doing the task:** load enough items to fill several screens.
  From the first screen and again at the end of the list, use an essential
  action without scrolling back to find it. Repeat at normal and enlarged
  text on a small phone, in a browser and from the Home Screen. For a control
  that opens the keyboard, also check that it and its next action stay reachable.
  A screenshot or a check for horizontal overflow alone does not pass this test.
- **Design for fingers, the keyboard, and screen edges.** Apply the touch-target,
  input, and safe-area rules below. Check that the focused input and its next
  action remain reachable with the keyboard open, and that the last item scrolls
  clear of any fixed controls. Don't rely on hover.
- **Test the task, not just the screenshot.** Use `fas screencheck` at the phone
  sizes above, at default and Huge text. Then walk through the primary task on
  iOS Safari and Android Chrome: tap the main controls, enter text if applicable,
  navigate back, and rotate. Check for clipped controls, hidden actions, or lost
  state. Record the browser and result; mark a phone/browser check as unverified
  if you only ran viewport emulation.

### Start with the task

Show the user's content or the next useful action on the first phone screen.
Use a short title when it helps people orient themselves. Skip welcome banners,
taglines, repeated headings, and long introductions on routine screens. Keep
frequent controls beside the task; put persistent preferences in Settings.
Keep instructions where they prevent mistakes, and make empty and error states
tell people what to do next. These are design defaults, not a single required layout.

![Chordbook concept: a welcome banner pushes the songs down; a compact Library header leaves search and songs visible immediately.](assets/mobile-ui/task-first-chordbook.png)

*Concept mockup, not screenshots of the live app.* [Sayback's navigation](https://github.com/freeappstore-online/sayback/blob/main/web/src/App.tsx#L24-L37) is an example of compact, direct navigation with space for playback. A song library and reader can use separate full-width screens on a phone instead of squeezing both panes together.

References: [WCAG 2.2](https://www.w3.org/TR/WCAG22/) for web accessibility,
[web.dev's PWA checklist](https://web.dev/articles/pwa-checklist) for installed web-app behavior, and [Apple's interface writing guide](https://developer.apple.com/design/human-interface-guidelines/writing) for concise copy. The Free App Store layout recommendations are our own.

## Installed phone PWA: stable app bars

Aim for an app that feels at home when launched from the Home Screen, not just
a site that fits in a browser tab. Core supported tasks must work in installed
mode as well as in the browser. Test a real install; a responsive screenshot
or a manifest alone does not establish this. Do not claim that features work
offline unless they were designed and verified to do so.

Use the SDK Shell first. One reliable option for a custom frame with persistent bars is to give the
middle content one vertical scroll region. Keep the header and bottom bar as
siblings *outside* it. A top bar can be omitted, as can a bottom bar. If there
are two bottom rows, such as playback and navigation, stack them in one footer
and apply the bottom safe area once.

```html
<!-- In <head> for an edge-to-edge custom frame; keep browser zoom enabled. -->
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">

<div class="phone-frame">
  <header class="phone-top">Library</header>
  <main class="phone-content" id="main" tabindex="0" aria-label="Library">
    <!-- Search, the song list, and other page content -->
  </main>
  <nav class="phone-bottom" aria-label="Main">
    <!-- Primary navigation links -->
  </nav>
</div>
```

```css
/* Scope this to an app using this custom, viewport-height frame. */
html, body { margin: 0; }
.phone-frame {
  box-sizing: border-box;
  block-size: 100svh;
  block-size: 100dvh;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  padding-left: env(safe-area-inset-left, 0px);
  padding-right: env(safe-area-inset-right, 0px);
}
.phone-top { padding-top: env(safe-area-inset-top, 0px); }
.phone-content {
  min-block-size: 0;
  min-inline-size: 0;
  overflow: auto;
  overscroll-behavior-y: contain;
}
.phone-bottom { padding-bottom: env(safe-area-inset-bottom, 0px); }
```

Omit the corresponding grid row if you omit a bar; put the top or bottom safe
area on the frame instead if no bar owns it. If the Shell or installed status
bar already owns an inset, do not apply it again. Keep a visible focus style on
the scroll region and use local horizontal scrolling only for intrinsically wide
content.

**Pitfalls:** Don't put persistent bars inside the scroll region, make both the
page and its content scroll vertically, or depend on `position: fixed` inside a
transformed or containing ancestor. Don't add a hard-coded footer spacer on
top of space the grid already reserves. `dvh` is not a guarantee that Safari
will resize the layout for the keyboard; verify focus and the next action in
practice, and keep critical actions in the scrolling form when needed.

**Phone acceptance:** install from iOS Safari and Android Chrome, and launch from
the Home Screen. On a long page, scroll and pull past both ends: the persistent
bars stay at their edges and the first and last controls remain reachable.
Then navigate away and back, open and dismiss the keyboard near the last
field, rotate where supported, and repeat with enlarged text. Compare with
browser-tab mode. Record device, OS, browser, installed mode, and results;
label emulation as such. This is a verification recipe, not evidence that
every existing app has passed.

## Viewport & layout

1. **Never scroll sideways, never crop a control.** From 320px wide, at every text
   size, the page does not scroll horizontally. Wide content (tables, code, canvases)
   scrolls in its own box. *Why:* sideways scroll and cropped controls make an app
   unusable at large text. *Verify:* **checked, fails the run** (overflow); also look at real
   controls, since a crop can happen without overflow.
2. **Size full-height layouts with `dvh` or `svh`, never `100vh`.** `100vh` is the
   tallest the viewport gets, so on a phone with a visible browser bar the bottom of
   the page sits under it. Use `100dvh` for a container that follows the bar and
   `100svh` for one that must always fit. *Verify:* **checked** (`fas check`,
   `unsafe-vh`).
3. **Content follows the text size; the frame does not.** Reading text, lists and
   forms use `rem` so the text-size setting enlarges them. Bars you build yourself
   (see rule 19) keep a fixed height at every text size; their labels may grow with
   it up to a cap. *Why:* chrome that grows with the text pushes content out.
   *Verify:* **checked** (bar heights unchanged and bar text ≤ 14px at Huge text).
4. **Pad every safe area once, and let content clear fixed bars.** Fixed bars at the
   bottom pad `env(safe-area-inset-bottom)`; in landscape the top bar, content and
   bottom bars also pad `env(safe-area-inset-left)` and `-right` (the notch side).
   Content scrolls fully clear of a bar using its real height, and toasts and menus
   open above it. *Why:* padding twice leaves a gap, not at all leaves controls
   under the home indicator or notch. *Verify:* **checked** (bottom bars and
   clearance); side insets by hand on a notched device or its emulation.
5. **Design for a phone on its side.** It is about 390px tall: bars stay one row,
   there is no status bar (the SDK hides it on a touch device in landscape), and
   nothing relies on vertical room. *Verify:* **checked** at 844×390 with touch.
6. **Text of any length and script.** Use logical properties (`ms-*`, `pe-*`,
   `text-start`) instead of left/right, let words wrap (`[overflow-wrap:anywhere]`),
   and leave room for translated, CJK and right-to-left text; don't assume one
   word per line height. Prefer container queries (`@container`) over viewport
   breakpoints for components that live in different-width places. *Verify by
   hand:* set `dir="rtl"` on `<html>` and paste a long unbroken string.
7. **Every screen has its four states.** Loading, empty, error and offline each show
   something useful with a way forward (retry, create the first item). Use the
   Shell's `useOnline()` and error/loading fallbacks. *Why:* a blank screen reads as
   a broken app. *Verify by hand:* throttle to offline, return empty data, throw.
8. **Design note (guidance, not checked): the screen shows the task.** Credits,
   sources, technical notes, per-item options and long explanations go in a dialog or
   a detail screen. No hero heading or intro text above the content.

Fixed in: [books dbe4dbd](https://github.com/freeappstore-online/books/commit/dbe4dbd),
[language 6ad14b5](https://github.com/freeappstore-online/language/commit/6ad14b5),
[accompanist 4eef096](https://github.com/freeappstore-online/accompanist/commit/4eef096),
[sayback#48](https://github.com/freeappstore-online/sayback/issues/48),
[platform#915](https://github.com/freeappstore-online/platform/issues/915),
[books 7d88a13](https://github.com/freeappstore-online/books/commit/7d88a13),
[sayback#49](https://github.com/freeappstore-online/sayback/issues/49),
[platform#916](https://github.com/freeappstore-online/platform/issues/916),
[sayback e69ee78](https://github.com/freeappstore-online/sayback/commit/e69ee78),
[platform#913](https://github.com/freeappstore-online/platform/issues/913),
[sayback 80924b2](https://github.com/freeappstore-online/sayback/commit/80924b2).

## Touch & input

9. **Targets: 44×44px on touch, at least 24×24px with a mouse.** Every button, chip,
   toggle and menu item, with room between neighbours. WCAG 2.2 (2.5.8, AA) requires
   24×24 CSS px; 44 is Apple's guideline and WCAG's AAA (2.5.5), and Material uses
   48dp, so touch gets the larger size. Inline links in a sentence are exempt.
   *Verify:* **checked** (44 on the touch viewports, 24 on desktop).
10. **Inputs use a 16px font and zoom stays on.** iOS Safari zooms into a focused
    input under 16px and leaves the page zoomed, so the top and bottom bars move
    off screen. Set `font-size: max(16px, 1rem)` on `input`, `select` and `textarea`:
    a bare `1rem` is 14px at the Small text size, and `font: inherit` inside a small
    label is under 16px too. Never disable page zoom
    (`user-scalable=no`, `maximum-scale=1`). Add `touch-action: manipulation` to
    controls that are tapped quickly, to stop double-tap zoom. *Verify:*
    **checked, fails the run** (font size).
11. **The on-screen keyboard never hides the focused field or a bottom bar.** Keep
    the focused field in view (`scrollIntoView({ block: 'nearest' })` on focus), and
    track `window.visualViewport` for layouts that pin something to the bottom.
    Where supported (Chromium), `interactive-widget=resizes-content` in the viewport
    meta makes the layout shrink with the keyboard; iOS Safari ignores it, so don't
    depend on it. *Verify by hand:* focus the last field on a phone.
12. **Gestures don't fight the browser.** Use `overscroll-behavior: contain` on
    inner scrollers and sheets so they don't trigger pull-to-refresh or swipe-back
    behind them. Keep text selectable and long-press working on content (don't set
    `user-select: none` on text; limit it to controls and game surfaces). Offer a
    button for anything a swipe or long-press does. *Verify by hand.*
13. **Prefer native overlays.** A modal is `<dialog>` opened with `showModal()`; a
    menu or popover uses the Popover API where supported, which gives tap-outside
    (light dismiss) and Escape for free. Or use the SDK `Modal` and `ConfirmDialog`.
    Escape closes only the topmost one; focus returns to the control that opened it.
    See [Overlays](ui.md#overlays). *Verify by hand.*

Fixed in: [books 73ba1d0](https://github.com/freeappstore-online/books/commit/73ba1d0),
[books 622b116](https://github.com/freeappstore-online/books/commit/622b116),
[books 8168924](https://github.com/freeappstore-online/books/commit/8168924),
[calories d6eb68f](https://github.com/freeappstore-online/calories/commit/d6eb68f).

## Accessibility

14. **Every app supports light and dark themes and user-controlled text size.**
    Keep Settings → Appearance reachable. The SDK Shell provides these controls
    by default; custom frames must preserve equivalent controls and apply the
    preference across screens. Text, icons, highlights, and selection marks
    must retain WCAG AA contrast in both themes. Use the theme tokens and
    check both themes at default and enlarged text with real app content.
15. **Respect `prefers-reduced-motion`.** Wrap non-essential animation and
    transitions in `@media (prefers-reduced-motion: no-preference)` (or turn them
    off under `reduce`), including auto-playing and parallax effects. *Verify by
    hand:* enable Reduce motion in the OS.
16. **Work under `forced-colors`.** In Windows High Contrast the system replaces
    your colours. Don't convey state by colour or background alone, keep borders on
    controls, and use system colours (`CanvasText`, `Highlight`) for custom
    focus or selection marks. *Verify by hand:* emulate `forced-colors: active` in
    DevTools.
17. **Keyboard and names.** Everything works with the keyboard, focus is visible,
    every icon-only button has an `aria-label`, and each screen has one `<h1>`
    (visually hidden is fine). See [Screens](ui.md#screens). *Verify by hand:* tab
    through every screen.

Fixed in: [books fc64a9c](https://github.com/freeappstore-online/books/commit/fc64a9c).

## The frame belongs to the SDK

18. **Use one top bar at most; bottom navigation is optional.** If present,
    the Shell top bar stays one row high at every width and text size. On small
    phones, follow the [small-phone checklist](#small-phone-ui-checklist) for
    direct navigation, compact labels, and optional overflow. The SDK supports top or
    bottom placement, and apps can compose distinct bars when needed. Current
    SDK defaults may still show labels or a menu; this is the design rule,
    not a claim that the default renderer has changed. See
    [phone layout and SDK behavior](ui.md#phones-top-bar-bottom-tabs-content-first).
    *Verify:* **checked** (a Shell top bar that is not 49px fails the run;
    bottom-bar height and status-bar overlap warn). Check direct navigation,
    icon names, and tap targets by hand.
19. **Don't fight the frame.** Take bar sizes, safe areas and the status bar from the
    SDK; don't restate or override its classes. An app with its own bottom bar (a
    player) sets `statusBar={false}` and pads the safe area itself, or puts
    `<StatusBar />` inside its bar, never both. Keep the SDK `@source` and `@theme`
    lines in `index.css` and custom CSS in `@layer components`
    ([Styling](ui.md#styling)). When an SDK component looks wrong, update the SDK or
    report it. *Why:* frame fixes ship in the SDK and a local override pins the bug.
20. **Stay on the current SDK.** A `0.x` caret range never crosses a minor version
    (`^0.20.0` never gets 0.21). Keep the range on the latest minor. *Verify:*
    **checked** (`fas check` warns when the SDK is behind).

Fixed in: [sayback#35](https://github.com/freeappstore-online/sayback/issues/35),
[spreadsheet 5aeecce](https://github.com/freeappstore-online/spreadsheet/commit/5aeecce),
[platform#908](https://github.com/freeappstore-online/platform/issues/908),
[dodge-drop 6869e7a](https://github.com/freeappstore-online/dodge-drop/commit/6869e7a).
