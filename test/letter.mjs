// The phone approval page's Read it: a cover letter's text as blocks (public/letter.js), which the page turns into
// its own elements. Nothing in a letter may come out as markup.
// Run:  node test/letter.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { letterBlocks, letterRuns } from "../public/letter.js";

const p = (...runs) => ({ type: "p", runs });
const t = (text) => ({ t: text });
const b = (text) => ({ t: text, b: true });

// the letter the PC sends (scripts/job_deadlines.py letter_text): paragraphs, one bullet list, a sign-off
const letter = "Dear Hooli Team,\n\nI build agents that run overnight.\nThey report in the morning.\n\n"
  + "- **Agents:** a research agent\n- **Data:** Python and SQL every day\n\nKind regards,\n\nPat";
assert.deepEqual(letterBlocks(letter), [
  p(t("Dear Hooli Team,")),
  p(t("I build agents that run overnight. They report in the morning.")), // a wrapped paragraph is one paragraph
  { type: "ul", items: [[b("Agents:"), t(" a research agent")], [b("Data:"), t(" Python and SQL every day")]] },
  p(t("Kind regards,")),
  p(t("Pat")),
]);

// bold runs
assert.deepEqual(letterRuns("a **b** c **d**"), [t("a "), b("b"), t(" c "), b("d")]);
assert.deepEqual(letterRuns("**all of it**"), [b("all of it")]);
assert.deepEqual(letterRuns("no bold, 2 * 3 * 4 and a lone ** here"), [t("no bold, 2 * 3 * 4 and a lone ** here")]);
assert.deepEqual(letterRuns("**open only"), [t("**open only")]);
assert.deepEqual(letterRuns(""), []);
assert.deepEqual(letterRuns(null), []);

// lists: bullets and numbers are separate lists, a wrapped item stays one item, and a list ends the paragraph before it
assert.deepEqual(letterBlocks("Why me:\n* one\n+ two\n  still two\n1. first\n2) second\nAfter."), [
  p(t("Why me:")),
  { type: "ul", items: [[t("one")], [t("two still two")]] },
  { type: "ol", items: [[t("first")], [t("second")]] },
  p(t("After.")),
]);
// a year or a dash inside a line isn't a list
assert.deepEqual(letterBlocks("2026. A year, not item 2026.\nwell - known"), [p(t("2026. A year, not item 2026. well - known"))]);

// headings, Windows line endings, blank lines and nothing at all
assert.deepEqual(letterBlocks("## Why Hooli ##\r\n\r\n\r\nBecause.\r\n"), [{ type: "h", runs: [t("Why Hooli")] }, p(t("Because."))]);
assert.deepEqual(letterBlocks("Line one\n# Heading\nLine two"), [p(t("Line one")), { type: "h", runs: [t("Heading")] }, p(t("Line two"))]);
assert.deepEqual(letterBlocks("One\rTwo\r\rThree"), [p(t("One Two")), p(t("Three"))], "old line endings too");
assert.deepEqual(letterBlocks(""), []);
assert.deepEqual(letterBlocks(" \n\t\n"), []);
assert.deepEqual(letterBlocks(undefined), []);

// markup in a letter stays text: the blocks only ever hold strings, and the page sets them as text
const hostile = "<img src=x onerror=alert(1)>\n\n- <script>alert(2)</script> **<b>bold</b>**\n\n[link](javascript:alert(3))";
const blocks = letterBlocks(hostile);
assert.deepEqual(blocks, [
  p(t("<img src=x onerror=alert(1)>")),
  { type: "ul", items: [[t("<script>alert(2)</script> "), b("<b>bold</b>")]] },
  p(t("[link](javascript:alert(3))")), // links aren't made: a letter is read, not clicked
]);
const kinds = new Set(["p", "h", "ul", "ol"]);
for (const blk of blocks) assert.ok(kinds.has(blk.type));

// the page: it builds elements itself and never sets HTML from a string
const page = readFileSync(new URL("../public/approve.js", import.meta.url), "utf8");
assert.match(page, /import \{ letterBlocks \} from "\.\/letter\.js";/);
assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(page), "approve.js never writes HTML from text");
assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(readFileSync(new URL("../public/letter.js", import.meta.url), "utf8")));
// Read it and Ask for a change go through the same two routes as the full HQ, which check the login
assert.match(page, /api\("\/api\/letter", \{ key: it\.k \}\)/);
assert.match(page, /api\("\/api\/revise", \{ key, note: text \}\)/);
const html = readFileSync(new URL("../public/approve.html", import.meta.url), "utf8");
for (const id of ["reader", "reader-title", "reader-close", "reader-for", "reader-body", "reader-fix", "reader-note", "reader-send", "reader-result"]) {
  assert.ok(html.includes(`id="${id}"`), `approve.html has #${id}`);
  if (id !== "reader-title") assert.ok(page.includes(`$("${id}")`), `approve.js uses #${id}`);
}
assert.match(html, /<textarea id="reader-note"[^>]*maxlength="500"/, "as long as the Worker takes (CHANGE_MAX)");
console.log("letter test passed");
