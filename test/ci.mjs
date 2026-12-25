// The test run on GitHub (.github/workflows/test.yml) and the list of tests it runs.
// A test file that isn't in `npm test` never runs, here or there, so every test/*.mjs has to be listed. And the
// workflow may only read the repository and run the tests: no secrets, no deploy, nothing installed.
// Run:  node test/ci.mjs
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
// Windows' git may check files out with CRLF line endings; what GitHub runs is the repository's copy, which is LF
const read = (path) => readFileSync(new URL(path, root), "utf8").replace(/\r\n/g, "\n");

// ---- every Worker test is in `npm test`, once ----
const script = JSON.parse(read("package.json")).scripts.test;
const listed = [...script.matchAll(/node --no-warnings (test\/[\w.-]+\.mjs)/g)].map((m) => m[1]);
const onDisk = readdirSync(new URL("test/", root)).filter((f) => f.endsWith(".mjs")).map((f) => `test/${f}`).sort();
assert.deepEqual([...listed].sort(), onDisk, "every test/*.mjs is in package.json's test script, once");
assert.equal(script.split(" && ").length, listed.length, "and the script runs nothing else");
assert.ok(onDisk.length >= 25);

// ---- the workflow ----
const wf = read(".github/workflows/test.yml");
assert.ok(!wf.includes("\t"), "spaces, not tabs: YAML refuses tabs");
const code = wf.replace(/^\s*#.*$/gm, ""); // without its comments
// it can read the repository and nothing more
assert.match(code, /^permissions:\n  contents: read\n/m);
assert.equal(code.match(/^permissions:/gm).length, 1, "no job gives itself more");
assert.ok(!/\bwrite\b|write-all|id-token/.test(code));
// it runs for a push to main, a pull request, or by hand: never the trigger that hands a stranger's pull request your secrets
assert.match(code, /^on:\n  push:\n    branches: \[main\]\n  pull_request:\n  workflow_dispatch:\n/m);
assert.ok(!/pull_request_target|workflow_run|schedule:/.test(code));
// no secrets, no deploy, nothing installed
assert.ok(!/secrets\.|GITHUB_TOKEN|\benv:|\bwrangler\b|\bdeploy|\bnpm (ci|install|i)\b|\bnpx\b|\bpip3?\b|\bcurl\b|\bwget\b|\bsudo\b/i.test(code), "it only runs the tests");
// nothing from the event (a branch name, a pull request's title) is pasted into a command
assert.deepEqual(code.match(/\$\{\{[^}]*\}\}/g), ["${{ github.ref }}"]);
assert.match(code, /^  group: tests-\$\{\{ github\.ref \}\}$/m);
// only GitHub's own actions, each at a named major version, and the checkout keeps no login behind
const uses = [...code.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
assert.deepEqual(uses, ["actions/checkout@v7", "actions/setup-node@v7", "actions/setup-python@v7"]);
assert.match(code, /uses: actions\/checkout@v7\n        with:\n          persist-credentials: false\n/);
assert.match(code, /node-version: 22\n/, "node:sqlite needs Node 22.13 or newer");
// the same two sets of tests as `npm run ship`: npm test, then every test/*.py, stopping at the first failure
const runs = [...code.matchAll(/^      - name: (.+)\n        run: (.*)$/gm)].map((m) => [m[1], m[2]]);
assert.deepEqual(runs, [["Worker tests", "npm test"], ["Python tests", "|"]]);
assert.match(code, /run: \|\n          set -euo pipefail\n          for t in test\/\*\.py; do\n            echo "== \$t"\n            python "\$t"\n          done\n$/);
assert.match(code, /timeout-minutes: 10\n/);

// ---- the one test GitHub can't run says so, and only there ----
const money = read("test/money.py");
assert.match(money, /if money\.Ledger is None and os\.environ\.get\("CI"\):\n(    #.*\n)*    print\("money test skipped: [^"]+"\)\n    sys\.exit\(0\)\n/);
assert.ok(money.indexOf('os.environ.get("CI")') < money.indexOf("assert money.Ledger is not None"), "on your own PC a missing package still fails");
console.log("ci: ok");
