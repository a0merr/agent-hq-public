// What phone alerts say: plain words, the bot's name, what to do, and how much is waiting.
// Run:  node test/alerts.mjs
import assert from "node:assert/strict";
import { alertMessage, clip, summaryPush } from "../src/index.js";

// a bot waiting on you with a list: the title is what happened, the body is who and what to do
const apps = alertMessage({ name: "Applications", status: "needs_approval", message: "Insmed application closes Dec 21 (in 5 days), not submitted yet",
  ask: { do: "Submit these yourself, then set their status to applied in the job tracker (job_search_tracker.csv).", items: [{ t: "a" }, { t: "b" }], more: 7 } });
assert.equal(apps.title, "Insmed application closes Dec 21 (in 5 days), not submitted yet");
assert.equal(apps.body, "Applications: Submit these yourself, then set their status to applied in the job tracker (job_search_tracker.csv). Tap to see all 9.");

// only the first sentence of a long "what to do", so the count still fits
const picks = alertMessage({ name: "GoodPicks scheduler", status: "needs_approval", message: "10 picks waiting for your review (Dec 16)",
  ask: { do: "Approve or reject each pick in the GoodPicks review queue. Nothing is published until you do. If the page doesn't open, start the dashboard with launch_dashboard.bat.", items: Array.from({ length: 10 }, () => ({ t: "x" })) } });
assert.equal(picks.body, "GoodPicks scheduler: Approve or reject each pick in the GoodPicks review queue. Tap to see all 10.");
const one = alertMessage({ name: "Inbox", status: "needs_approval", message: "Important email from Ann: Contract", ask: { do: "Read them in Gmail", items: [{ t: "x" }] } });
assert.equal(one.body, "Inbox: Read them in Gmail. Tap to see it.");

// a long title is cut at a word, with an ellipsis
const gap = alertMessage({ name: "Price scanner", status: "needs_approval",
  message: "3 price gaps, biggest: YES on Kalshi, New York Dec 17, 52° to 53° and some more words here", ask: { do: "Prices move fast: check first." } });
assert.ok(gap.title.length <= 70 && gap.title.endsWith("\u2026") && !/\s\u2026$/.test(gap.title), gap.title);
assert.equal(gap.body, "Price scanner: Prices move fast: check first. Tap to open it.");

// Claude Code asking permission: name in the title, where to answer in the body
const cc = alertMessage({ id: "cc-agent-hq", name: "Claude Code: agent-hq", system: "Claude Code", status: "needs_approval", message: "Wants to use Bash: git push origin main" });
assert.deepEqual(cc, { title: "Claude Code: agent-hq is waiting on you", body: "Wants to use Bash: git push origin main. Approve or deny it in its session." });
// a scheduled bot that runs on Claude Code finished with a report: nothing to approve in a session
const jh = alertMessage({ id: "job-hunter", name: "Job Hunter", system: "Claude Code", status: "needs_approval", message: "17 new matches" });
assert.deepEqual(jh, { title: "Job Hunter is waiting on you", body: "17 new matches. Tap to see what it needs." });

// errors and finishes
assert.deepEqual(alertMessage({ name: "Grader", status: "error", message: "ESPN didn't answer" }),
  { title: "Grader stopped with an error", body: "ESPN didn't answer. Tap to see its terminal." });
assert.equal(alertMessage({ name: "Grader", status: "error", message: "" }).body, "It didn't say why. Tap to see its terminal.");
assert.deepEqual(alertMessage({ name: "Writer", status: "answered", message: "Draft ready" }), { title: "Writer finished", body: "Draft ready" });

// clip never splits a word
assert.equal(clip("one two three four", 12), "one two\u2026");
assert.equal(clip("short", 12), "short");

// the morning summary names who needs you
const base = { counts: { ran: 2, reports: 1 }, names: { waiting: ["Applications", "My Channel", "GoodPicks scheduler", "Inbox"], errors: [], missed: ["Job Hunter"] } };
assert.deepEqual(summaryPush(base), {
  title: "Morning summary: 5 things need you",
  body: "Waiting on you: Applications, My Channel, GoodPicks scheduler and 1 more. Missed a run: Job Hunter. Overnight: 2 bots ran, 1 new report.",
  url: "/?summary=1",
});
assert.deepEqual(summaryPush({ counts: { ran: 0, reports: 0 }, names: { waiting: [], errors: [], missed: [] } }),
  { title: "Morning summary: all quiet", body: "Nothing ran overnight.", url: "/?summary=1" });
assert.equal(summaryPush({ counts: { ran: 1, reports: 0 }, names: { waiting: ["Money"], errors: [], missed: [] } }).body,
  "Waiting on you: Money. Overnight: 1 bot ran.");

// your PC is off because you turned it off: said, without counting as something that needs you
assert.deepEqual(summaryPush({ counts: { ran: 0, reports: 0 }, names: { waiting: [], errors: [], missed: [], paused: ["Money", "Inbox"] } }),
  { title: "Morning summary: all quiet", body: "Your PC is off, as you left it: 2 bots paused. Nothing ran overnight.", url: "/?summary=1" });
assert.deepEqual(summaryPush({ counts: { ran: 1, reports: 0 }, names: { waiting: ["Money"], errors: [], missed: [], paused: [] } }),
  { title: "Morning summary: 1 thing needs you", body: "Waiting on you: Money. Your PC is off, as you left it. Overnight: 1 bot ran.", url: "/?summary=1" });

console.log("alerts.mjs: all checks passed");
