/** #770 / #1010: loading votes cannot disrupt the replacement Last updated sort or scroll position. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const storefrontSource = readFileSync(new URL("../storefront.js", import.meta.url), "utf8");

function el(props = {}) {
  const handlers = {};
  return {
    dataset: {}, attributes: {}, parent: null,
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute(k, v) { this.attributes[k] = v; },
    getAttribute(k) { return this.attributes[k] ?? null; },
    removeAttribute(k) { delete this.attributes[k]; },
    addEventListener(type, h) { (handlers[type] ||= []).push(h); },
    // Bubbles through the parent chain, like a real DOM event.
    dispatchEvent(e) {
      for (let n = this; n; n = n.parent) for (const h of n.handlers[e.type] || []) h({ type: e.type, target: this });
    },
    closest(sel) { return sel === ".filter-btn" && this.isFilterBtn ? this : null; },
    handlers,
    ...props,
  };
}

async function runSort({ sort = "updated", showVotes = true } = {}) {
  const toolbar = el();
  const sortBar = el({ parent: toolbar });
  const buttons = ["newest", "updated", "az"].map((sort) => el({ parent: sortBar, isFilterBtn: true, dataset: { sort } }));
  sortBar.querySelectorAll = () => buttons;
  sortBar.querySelector = (sel) => buttons.find((b) => sel.includes(`"${b.dataset.sort}"`)) || null;

  const cards = ["a", "b", "c", "d", "e", "f"].map((id) => {
    const card = el({ dataset: { votes: "0" } });
    card.attributes["data-id"] = id;
    card.attributes["data-name"] = id.toUpperCase();
    const published = { a: "2026-10-01T00:00:00Z", b: "2026-11-01T00:00:00Z", c: "2026-12-01T00:00:00Z", f: "2026-11-15T00:00:00Z" };
    const updated = { a: "2026-12-14T10:00:00Z", b: "2026-12-13T10:00:00Z", c: "2026-12-13T10:00:00Z", e: "invalid" };
    if (published[id]) card.attributes["data-published"] = published[id];
    if (updated[id]) card.attributes["data-updated"] = updated[id];
    const count = el({ textContent: "0" });
    const vote = el({ dataset: { appId: id }, closest: (sel) => (sel === ".app-card" ? card : null), querySelector: () => count });
    card.vote = vote;
    return card;
  });
  const grid = el({ order: [...cards] });
  grid.querySelectorAll = () => [...grid.order];
  grid.appendChild = (c) => { grid.order = grid.order.filter((x) => x !== c).concat(c); };

  let scrolled = 0;
  const section = el({ getBoundingClientRect: () => ({ top: -500 }), scrollIntoView() { scrolled++; } });
  const elements = { sortBar, "apps-grid": grid, apps: section };

  let resolveVotes;
  const votesLoaded = new Promise((r) => { resolveVotes = r; });
  const window = { location: { href: "https://freeappstore.online/?sort=" + sort }, history: { replaceState() {} }, matchMedia: () => ({ matches: false }), addEventListener() {} };
  const requests = [];
  runInNewContext(storefrontSource, {
    window, URL, Node: { TEXT_NODE: 3 }, CSS: { escape: (v) => v },
    history: { replaceState() {} }, setTimeout() { return 1; }, clearTimeout() {},
    MouseEvent: function (type) { this.type = type; },
    getComputedStyle: (n) => ({ position: n === toolbar ? "sticky" : "static" }),
    localStorage: { getItem: () => null },
    document: {
      addEventListener() {},
      getElementById: (id) => elements[id] || null,
      querySelector: (sel) => (sel === ".apps-toolbar" ? toolbar : null),
      querySelectorAll: (sel) => (showVotes && sel.startsWith(".vote-btn") ? cards.map((c) => c.vote) : []),
    },
    fetch: (url) => {
      requests.push(url);
      if (!url.endsWith("/v1/store/votes")) return new Promise(() => {});
      setImmediate(resolveVotes);
      return Promise.resolve({ ok: true, json: async () => ({ votes: { c: 5, b: 2 }, voted: {} }) });
    },
  });

  if (showVotes) await votesLoaded;
  await new Promise((r) => setImmediate(r));
  return { order: grid.order.map((c) => c.attributes["data-id"]), scrolled, requests, window };
}

test("Last updated puts recent changes ahead of new publications, then falls back to publication date and id", async () => {
  const ui = await runSort();
  assert.deepEqual(ui.order, ["a", "b", "c", "f", "d", "e"]);
  assert.equal(ui.scrolled, 0, "loading counts must not scroll the visitor");
});

test("retired popular and unknown sort URLs use the supported newest default", async () => {
  for (const sort of ["popular", "unknown"]) {
    const ui = await runSort({ sort, showVotes: false });
    assert.equal(ui.window.__fasActiveSort(), "newest");
    assert.deepEqual(ui.order, ["c", "f", "b", "a", "d", "e"]);
  }
});

test("hiding rating controls avoids vote API requests and preserves the other sort choices", async () => {
  const ui = await runSort({ showVotes: false });
  assert.equal(ui.requests.filter(url => url.endsWith("/v1/store/votes")).length, 0);
  ui.window.__fasApplySort("az");
  assert.equal(ui.window.__fasActiveSort(), "az");
});
