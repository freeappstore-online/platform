import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../detail-page.js", import.meta.url), "utf8");
function run({ width = 1280, fine = true, userAgent = "Desktop", platform = "MacIntel", maxTouchPoints = 0 } = {}) {
  const attrs = new Map([["data-src", "https://timer.freeappstore.online"]]);
  const classes = new Set();
  const loads = [];
  let changed;
  let reload;
  const media = { matches: width >= 900 && fine, addEventListener(type, fn) { assert.equal(type, "change"); changed = fn; } };
  const iframe = {
    getAttribute: name => attrs.get(name) ?? null,
    removeAttribute: name => attrs.delete(name),
    get src() { return attrs.get("src"); },
    set src(value) { attrs.set("src", value); loads.push(value); },
  };
  runInNewContext(source, {
    navigator: { userAgent, platform, maxTouchPoints }, URL, Date,
    window: { matchMedia: query => { assert.match(query, /min-width: 900px/); assert.match(query, /hover: hover/); assert.match(query, /pointer: fine/); return media; } },
    document: {
      documentElement: { classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); } } },
      getElementById: id => id === "page-data" ? { textContent: '{"id":"timer"}' } : null,
      querySelector: selector => selector === ".phone-frame iframe" ? iframe : null,
      querySelectorAll: () => [{ addEventListener(type, fn) { assert.equal(type, "click"); reload = fn; } }],
    },
  });
  return { attrs, classes, loads, reload: () => reload(), resize(value) { media.matches = value; changed(); } };
}

for (const device of [
  { name: "iPhone", width: 430, userAgent: "iPhone Mobile", platform: "iPhone", maxTouchPoints: 5, fine: false },
  { name: "iPad portrait", width: 1024, userAgent: "iPad", platform: "iPad", maxTouchPoints: 5, fine: false },
  { name: "iPad landscape desktop-site with trackpad", width: 1366, userAgent: "Macintosh Safari", platform: "MacIntel", maxTouchPoints: 5, fine: true },
  { name: "Android tablet landscape", width: 1280, userAgent: "Android", platform: "Linux arm", maxTouchPoints: 5, fine: true },
]) test(`${device.name} never starts the embedded app`, () => {
  const ui = run(device);
  assert.equal(ui.classes.has("app-preview-desktop"), false);
  assert.equal(ui.attrs.has("src"), false);
  ui.reload(); ui.resize(true);
  assert.deepEqual(ui.loads, []);
});

test("desktop reload works; resizing unloads and restores the preview", () => {
  const ui = run();
  assert.equal(ui.classes.has("app-preview-desktop"), true);
  assert.deepEqual(ui.loads, ["https://timer.freeappstore.online"]);
  ui.reload(); assert.match(ui.loads[1], /\?_r=/);
  ui.resize(false);
  assert.equal(ui.attrs.has("src"), false);
  assert.equal(ui.classes.has("app-preview-desktop"), false);
  ui.reload(); assert.equal(ui.loads.length, 2);
  ui.resize(true); assert.equal(ui.loads.length, 3);
  assert.equal(ui.classes.has("app-preview-desktop"), true);
});
test("narrow desktops start without a preview; touch Windows desktops stay eligible with a fine pointer", () => {
  assert.deepEqual(run({ width: 800 }).loads, []);
  assert.equal(run({ platform: "Win32", maxTouchPoints: 10 }).classes.has("app-preview-desktop"), true);
});
