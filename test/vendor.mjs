// The HQ page runs no other site's code (security review, Dec 19 2026): three.js and xterm.js are served from
// public/vendor (scripts/vendor_libs.py), the CSP allows scripts from 'self' only, and the import map's hash in
// public/_headers matches the map. Run:  node test/vendor.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const root = new URL("../public/", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");

const html = read("index.html");
const map = html.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1];
const imports = JSON.parse(map).imports;
for (const [name, target] of Object.entries(imports)) assert.match(target, /^\/vendor\//, `${name} must come from /vendor/`);

const csp = read("_headers").match(/Content-Security-Policy: (.*)/)[1];
const scriptSrc = csp.match(/script-src ([^;]*)/)[1];
assert.doesNotMatch(csp, /jsdelivr|unpkg|cdnjs/, "no script or style CDN in the CSP");
const hash = `'sha256-${createHash("sha256").update(map).digest("base64")}'`;
assert.ok(scriptSrc.split(/\s+/).includes(hash), `public/_headers needs ${hash} for the import map`);
assert.deepEqual(scriptSrc.split(/\s+/).filter((s) => s !== hash), ["'self'"], "scripts from 'self' and the import map only");

const app = read("app.js");
assert.doesNotMatch(app, /https:\/\/cdn\./, "app.js loads nothing from a CDN");
const xterm = app.match(/const XTERM = "([^"]+)"/)[1];
const fit = app.match(/const XTERM_FIT = "([^"]+)"/)[1];

let manifest;
try {
  manifest = JSON.parse(read("vendor/manifest.json"));
} catch {
  assert.fail("public/vendor is empty: on the PC run  python scripts\\vendor_libs.py  (once, needs the internet), then ship");
}
const files = Object.keys(manifest);
const need = [
  `${imports.three.slice("/vendor/".length)}`,
  ...[...app.matchAll(/from "three\/addons\/([^"]+)"/g)].map((m) => `${imports["three/addons/"].slice("/vendor/".length)}${m[1]}`),
  `${xterm.slice("/vendor/".length)}/lib/xterm.mjs`, `${xterm.slice("/vendor/".length)}/css/xterm.css`, fit.slice("/vendor/".length),
];
for (const f of need) assert.ok(files.includes(f), `public/vendor is missing ${f}: run python scripts\\vendor_libs.py`);
for (const [f, want] of Object.entries(manifest)) {
  assert.ok(existsSync(new URL(`vendor/${f}`, root)), `missing public/vendor/${f}`);
  const got = `sha384-${createHash("sha384").update(readFileSync(new URL(`vendor/${f}`, root))).digest("base64")}`;
  assert.equal(got, want, `public/vendor/${f} changed since scripts/vendor_libs.py copied it`);
}
console.log(`vendor: ok (${files.length} files)`);
