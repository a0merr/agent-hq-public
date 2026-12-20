// The public demo (wrangler.demo.jsonc): /api/mode says so and every other route refuses, with no database.
// Run:  node test/demo.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";

const call = (path, env, init = {}) => worker.fetch(new Request(`https://agent-hq-demo.example.workers.dev${path}`, init), env);
const demo = { DEMO: "true", DEMO_REPO: "https://github.com/someone/agent-hq-public" };

assert.deepEqual(await (await call("/api/mode", demo)).json(), { demo: true, repo: "https://github.com/someone/agent-hq-public" });
for (const [path, init] of [["/api/status"], ["/api/chief"], ["/api/login", { method: "POST", body: "{}" }],
  ["/api/checkin", { method: "POST", headers: { Authorization: "Bearer x" }, body: "{}" }], ["/api/shell/status"], ["/api/tasks"]]) {
  const r = await call(path, demo, init);
  assert.equal(r.status, 404, `${path} answers nothing in the demo`);
  assert.match((await r.json()).error, /public demo/);
}
assert.equal((await call("/api/health", demo)).status, 200);
// the real HQ: not a demo, and /api/mode says only that
assert.deepEqual(await (await call("/api/mode", {})).json(), { demo: false });

// the demo deployment's config: no database, no Durable Object, no cron, no secrets
const cfg = JSON.parse(readFileSync(new URL("../wrangler.demo.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, ""));
assert.equal(cfg.name, "agent-hq-demo");
assert.equal(cfg.vars.DEMO, "true");
assert.equal(cfg.preview_urls, false);
for (const k of ["d1_databases", "durable_objects", "triggers", "migrations"]) assert.ok(!(k in cfg), `no ${k} in the demo`);
console.log("demo: ok");
