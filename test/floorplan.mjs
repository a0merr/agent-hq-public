// The office's floor plan (public/floorplan.js): how big the building is for a roster, where its glass walls,
// doors and room dividers stand, and the ways the robots walk. No pane of glass and no divider may stand where a
// robot walks, in any size of building; the trees stay off the building and the path.
// Run:  node test/floorplan.mjs
import assert from "node:assert/strict";
import {
  WW, DW, EW, SD, OWNER_W, ROOM_PAD, DOOR_W, ROBOT_HALF, deskRows, deskSlots, deskSpot, CHAIR_Z, couchRows, COUCH_X, couchZ,
  COUCH_SEATS, standSpot, deskWay, couchWay, standWay, wayIn, planOffice, stops, paneSpans, glassWalls, treeSpots,
  WALKWAY, DIVIDER_Z, DIVIDER_T, dividerSpan, dividers, CHIEF_W, CHIEF_SEATS, RECEPTION_MIN, chiefDesk, chiefWay,
} from "../public/floorplan.js";

const near = (a, b) => Math.abs(a - b) < 1e-9;
const tidy = (v) => (Array.isArray(v) ? v.map(tidy) : Math.round(v * 1e6) / 1e6); // 3.8499999999999996 is 3.85

// ---- the building for a roster ----
// nobody yet: two open rooms wide, one row, and never shallower than 22
let p = planOffice([]);
assert.deepEqual([p.cols, p.rows, p.rowDepths, p.D, p.W], [2, 1, [7], 22, WW + 2 * DW + EW]);
assert.equal(p.hallZ, 7, "the hall runs along the front of the last row of rooms");
// the real HQ's rooms on Dec 25 2026: seven rooms, the fourth with eleven bots
p = planOffice([3, 4, 3, 11, 1, 1, 2]);
assert.deepEqual([p.cols, p.rows], [3, 3]);
assert.ok(near(p.rowDepths[0], 7) && near(p.rowDepths[1], 12.4) && near(p.rowDepths[2], 7), "a row is as deep as its fullest room");
assert.ok(near(p.D, 26.4 + SD) && p.W === WW + 3 * DW + EW && p.ex === WW + 3 * DW);
assert.equal(p.breakD + (p.D - p.breakD), p.D);
assert.ok(p.sD + p.mD < p.D - 3, "the kitchen and restrooms keep some depth");
// the front door is in the middle of reception, which starts where the owner's office ends
assert.ok(near(p.doorX, (WW + OWNER_W + p.ex) / 2));
// a room is deep enough for a desk for every robot in it
for (let n = 0; n <= 60; n++) {
  const d = planOffice([n]).rowDepths[0];
  assert.ok(deskSlots(n, d) >= n && deskRows(d) * 3 >= n, `${n} robots fit a room ${d} deep`);
}
assert.deepEqual(tidy(Object.values(deskSpot(10, 20, 0))), [11.8, 21.6]);
assert.deepEqual(tidy(Object.values(deskSpot(10, 20, 4))), [15, 24.3], "three desks to a row");

// ---- Chief's office ----
// the real HQ: Chief and "Chief asks" are the whole Office room. With an office of their own the departments are six,
// in two rows, and reception starts after Chief's office with the front door in its middle.
const real = { all: [3, 4, 3, 11, 1, 2, 1], others: [3, 4, 3, 11, 1, 1] };
p = planOffice(real.all, { seats: 2, sizes: real.others });
assert.deepEqual([p.cols, p.rows, p.chief], [3, 2, { x: WW + OWNER_W, seats: 2 }]);
assert.deepEqual({ ...p, chief: null, receptionX: 0, doorX: 0 }, { ...planOffice(real.others), receptionX: 0, doorX: 0 }, "the rest of the plan is the plan for the other rooms");
assert.equal(p.receptionX, WW + OWNER_W + CHIEF_W);
assert.ok(near(p.doorX, (p.receptionX + p.ex) / 2) && p.ex - p.receptionX >= RECEPTION_MIN);
assert.equal(planOffice(real.all).receptionX, WW + OWNER_W, "without one, reception starts at the owner's office");
// a building two rooms wide has no room for it: the ordinary plan, with those robots at desks in their department
assert.deepEqual(planOffice([1, 2], { seats: 1, sizes: [1, 1] }), planOffice([1, 2]));
assert.equal(planOffice([1, 2], { seats: 1, sizes: [1, 1] }).chief, null);
// and so has one that is three wide only because of Chief's own room
assert.deepEqual(planOffice([4, 4, 1], { seats: 1, sizes: [4, 4] }), planOffice([4, 4, 1]));
// nobody to sit in it: no office; more than its desks: its desks
assert.deepEqual(planOffice(real.all, { seats: 0, sizes: real.all }), planOffice(real.all));
assert.equal(planOffice(real.all, { seats: 5, sizes: real.others }).chief.seats, CHIEF_SEATS);
// its desks are inside it, one behind the other, and reached from the door in its hall wall
for (let i = 0; i < CHIEF_SEATS; i++) {
  const at = chiefDesk(p, i);
  const seat = { x: at.x, z: at.z + CHAIR_Z };
  const way = chiefWay(seat, p);
  assert.ok(at.x - 0.85 > p.chief.x + ROOM_PAD + 1.9 && at.x + 0.85 < p.chief.x + CHIEF_W - ROOM_PAD, "the desk is right of the way in");
  assert.ok(at.z - 0.45 > p.hallZ + 1.4 && way.laneZ + ROBOT_HALF < p.D - ROOM_PAD, "and inside the office, lane included");
  const door = glassWalls(p).find((w) => w.alongX && near(w.at, p.hallZ + ROOM_PAD + 0.15) && w.a > WW + 6.5).doors[0];
  assert.ok(Math.abs(door[0] - way.aisleX) < 1e-9 && door[1] >= 2 * ROBOT_HALF + 0.2, "its robots walk in through the hall door");
  if (i) assert.ok(at.z - chiefDesk(p, i - 1).z >= 2.6, "room for a chair and a lane between the desks");
}

// ---- stops and panes ----
assert.deepEqual(stops(0, 10, 2.5), [0, 2.5, 5, 7.5, 10]);
assert.deepEqual(stops(0, 1, 5), [0, 1], "both ends, however short");
assert.deepEqual(paneSpans(0, 10), [[0, 10]]);
assert.deepEqual(paneSpans(0, 10, [[5, 2]]), [[0, 4], [6, 10]]);
assert.deepEqual(paneSpans(0, 10, [[8, 2], [3, 2]]), [[0, 2], [4, 7], [9, 10]], "doors in any order");
assert.deepEqual(tidy(paneSpans(0, 10, [[0.5, 1.2]])), [[1.1, 10]], "a door at the start leaves no sliver before it");
assert.deepEqual(tidy(paneSpans(0, 10, [[9.9, 1]])), [[0, 9.4]], "nor after one at the end");

// ---- a way in: aisle from the hall, lane, then the seat ----
assert.deepEqual(tidy(wayIn({ x: 20, z: 5 }, deskWay({ x: 20, z: 5 }, 9, true), 30)), [[18.4, 30], [18.4, 5.7], [19.3, 5.7], [19.3, 5], [20, 5]],
  "a desk chair is reached from the side, not through its back");
// behind the front row a robot walks its lane to the walkway on the room's left, and takes that to the hall
assert.deepEqual(tidy(wayIn({ x: 27.2, z: 5 }, deskWay({ x: 27.2, z: 5 }, 19, false), 30)), [[19.2, 30], [19.2, 5.7], [26.5, 5.7], [26.5, 5], [27.2, 5]]);
// the left column's own gap is that walkway, so its way is the same in any row
assert.deepEqual(deskWay({ x: deskSpot(19, 0, 0).x, z: 5 }, 19, true), deskWay({ x: deskSpot(19, 0, 0).x, z: 5 }, 19, false));
assert.ok(near(deskSpot(19, 0, 0).x - 1.6, 19 + WALKWAY));
assert.deepEqual(tidy(wayIn({ x: 3, z: 2.65 }, couchWay({ x: 3, z: 2.65 }), 30)), [[WW, 30], [WW, 3.85], [3, 3.85], [3, 2.65]]);

// ---- no glass and no divider where a robot walks ----
// every pane of every glass wall and every room's divider (the solid one its board hangs on), and every stretch a
// robot can walk: to each desk in each room, to each couch seat, to the first two rows of standing spots by the TV,
// and along the hall between the aisles
function panesOf(plan, rooms) {
  return [...glassWalls(plan), ...dividers(plan, rooms)].flatMap((w) => paneSpans(w.a, w.b, w.doors).map(([s, e]) => ({ alongX: w.alongX, at: w.at, s, e })));
}
// aisles: "old" sends every robot down the gap beside its desk, as the office did before Dec 25 2026
function waysOf(sizes, plan, aisles = "") {
  const ways = [];
  let left = WW, right = WW;
  const add = (name, pos, way) => {
    const c = wayIn(pos, way, plan.hallZ);
    for (let i = 1; i < c.length; i++) ways.push({ name, a: c[i - 1], b: c[i] });
    left = Math.min(left, way.aisleX);
    right = Math.max(right, way.aisleX);
  };
  let z = 0;
  plan.rowDepths.forEach((d, r) => {
    for (let c = 0; c < plan.cols; c++) {
      const n = sizes[r * plan.cols + c];
      if (n === undefined) continue; // an open room: no robot sits there
      for (let i = 0; i < deskSlots(n, d); i++) {
        const at = deskSpot(WW + c * DW, z, i);
        const seat = { x: at.x, z: at.z + CHAIR_Z };
        add(`room ${r * plan.cols + c} desk ${i}`, seat, deskWay(seat, WW + c * DW, aisles === "old" || r === plan.rows - 1));
      }
    }
    z += d;
  });
  for (let r = 0; r < couchRows(plan.breakD); r++) {
    for (const cx of COUCH_X) for (const { dx, dz } of COUCH_SEATS) {
      const seat = { x: cx + dx, z: couchZ(r) + dz };
      add(`couch row ${r}`, seat, couchWay(seat));
    }
  }
  for (let i = 0; i < 12; i++) add(`standing ${i}`, standSpot(i), standWay(standSpot(i)));
  for (let i = 0; i < (plan.chief?.seats ?? 0); i++) {
    const at = chiefDesk(plan, i);
    const seat = { x: at.x, z: at.z + CHAIR_Z };
    add(`Chief's office desk ${i}`, seat, chiefWay(seat, plan));
  }
  ways.push({ name: "hall", a: [left, plan.hallZ], b: [right, plan.hallZ] });
  return ways;
}
// chief: { seats, sizes } as planOffice takes it; the rooms are then `chief.sizes` when the plan has Chief's office
function inTheWay(all, aisles = "", chief = null) {
  const plan = planOffice(all, chief);
  const sizes = plan.chief ? chief.sizes : all;
  const hits = [];
  for (const w of waysOf(sizes, plan, aisles)) {
    const alongX = near(w.a[1], w.b[1]);
    const k = alongX ? 0 : 1; // the coordinate the way moves along
    const lo = Math.min(w.a[k], w.b[k]), hi = Math.max(w.a[k], w.b[k]);
    const fixed = w.a[1 - k];
    for (const pane of panesOf(plan, sizes.length)) {
      if (pane.alongX === alongX) { // side by side: closer than half a robot, over a shared stretch
        if (Math.abs(pane.at - fixed) < ROBOT_HALF - 0.01 && Math.min(hi, pane.e) - Math.max(lo, pane.s) > 0.05) hits.push(`${w.name} brushes the pane at ${pane.at}`);
      } else if (pane.at > lo + 1e-6 && pane.at < hi - 1e-6 && fixed > pane.s - ROBOT_HALF && fixed < pane.e + ROBOT_HALF) {
        hits.push(`${w.name} walks through the pane at ${pane.at} (${pane.s} to ${pane.e})`);
      }
    }
  }
  return hits;
}
const rosters = [[], [1], [2, 2], [3, 3, 3], [30], [1, 1, 1, 1], [3, 4, 3, 11, 1, 1, 2], [12, 9, 30, 4, 1, 22, 7, 3, 15], [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]];
// and sixty more of every width and depth, the same ones each run
let seed = 7;
const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
for (let i = 0; i < 60; i++) rosters.push(Array.from({ length: 1 + Math.floor(rnd() * 12) }, () => 1 + Math.floor(rnd() ** 2 * 40)));
for (const sizes of rosters) assert.deepEqual(inTheWay(sizes), [], `rooms of ${JSON.stringify(sizes)}`);
// and the same buildings with Chief's office: one or two robots taken out of the first, a middle and the last room
// (a room left empty is left out). Narrow buildings fall back to the ordinary plan, which is checked just the same.
let withOffice = 0;
for (const all of rosters) {
  for (const k of new Set([0, Math.floor(all.length / 2), all.length - 1])) {
    for (const seats of [1, 2]) {
      if (!(all[k] >= seats)) continue;
      const others = all.map((n, i) => (i === k ? n - seats : n)).filter((n) => n > 0);
      const chief = { seats, sizes: others };
      assert.deepEqual(inTheWay(all, "", chief), [], `rooms of ${JSON.stringify(all)}, ${seats} in Chief's office from room ${k}`);
      if (planOffice(all, chief).chief) withOffice++;
    }
  }
}
assert.ok(withOffice >= 100, `${withOffice} buildings had Chief's office`);
assert.deepEqual(inTheWay(real.all, "", { seats: 2, sizes: real.others }), []);
// what this replaced: with every robot going down the gap beside its desk, the ones behind the front row walked
// through the next room's divider and the board on it. The check sees that, in every building more than a row deep.
for (const sizes of rosters) {
  const old = inTheWay(sizes, "old");
  if (planOffice(sizes).rows === 1) assert.deepEqual(old, [], "one row of rooms: every robot is in the front row");
  else assert.ok(old.length > 0 && old.every((h) => /walks through/.test(h)), `rooms of ${JSON.stringify(sizes)} the old way`);
}
// each divider is inside its own room, under its board, and clear of the walkway beside it
{
  const sizes = [3, 4, 3, 11, 1, 1, 2];
  const plan = planOffice(sizes);
  const all = dividers(plan, sizes.length);
  assert.equal(all.length, sizes.length, "a divider for each department, none for an open room");
  all.forEach((dv, k) => {
    const x0 = WW + (k % plan.cols) * DW;
    assert.deepEqual([dv.a, dv.b], dividerSpan(x0));
    assert.ok(dv.a - (x0 + WALKWAY) >= ROBOT_HALF + 0.05, "a robot in the walkway passes its end");
    assert.ok(x0 + DW + WALKWAY - dv.b >= ROBOT_HALF + 0.05, "and so does one in the next room's walkway");
    assert.ok(dv.a <= x0 + 1.9 && dv.b >= x0 + 8.1, "the board (6.2 wide, from 1.9) hangs on it");
    assert.deepEqual(dv.doors, []);
  });
  assert.ok(near(all[3].at, plan.rowDepths[0] + DIVIDER_Z + DIVIDER_T / 2), "the second row's dividers are at the back of the second row");
  assert.equal(dividers(planOffice([]), 0).length, 0);
}
// the check itself sees a wall with no door: take the hall wall's doors away and robots walk through it
{
  const sizes = [3, 4, 3, 11, 1, 1, 2];
  const plan = planOffice(sizes);
  const closed = glassWalls(plan).map((w) => (w.alongX && near(w.at, plan.hallZ - ROOM_PAD - 0.15) ? { ...w, doors: [] } : w));
  const panes = closed.flatMap((w) => paneSpans(w.a, w.b, w.doors).map(([s, e]) => ({ alongX: w.alongX, at: w.at, s, e })));
  const through = waysOf(sizes, plan).filter((w) => !near(w.a[1], w.b[1])).some((w) => panes.some((q) => q.alongX
    && q.at > Math.min(w.a[1], w.b[1]) && q.at < Math.max(w.a[1], w.b[1]) && w.a[0] > q.s - ROBOT_HALF && w.a[0] < q.e + ROBOT_HALF));
  assert.ok(through, "without its doors the hall wall is in the way, and this test can tell");
}

// ---- the walls themselves ----
for (const sizes of rosters) {
  const plan = planOffice(sizes);
  const walls = glassWalls(plan);
  assert.ok(walls.length >= 9, "west wing, departments, east wing and the owner's office all have glass");
  for (const w of walls) {
    const span = w.alongX ? plan.W : plan.D;
    const across = w.alongX ? plan.D : plan.W;
    assert.ok(w.a >= 0 && w.b <= span && w.a < w.b && w.at > 0 && w.at < across, `a wall stays inside the building: ${JSON.stringify(w)}`);
    for (const [mid, width] of w.doors) {
      assert.ok(width >= 2 * ROBOT_HALF + 0.2, "a door is wider than a robot");
      assert.ok(mid + width / 2 > w.a && mid - width / 2 < w.b, `a door is in its wall: ${JSON.stringify(w)}`);
    }
  }
  // the hall wall has a door at both aisles of every room in the last row
  const hall = walls.filter((w) => w.alongX && near(w.at, plan.hallZ - ROOM_PAD - 0.15));
  assert.equal(hall.length, plan.cols);
  hall.forEach((w, c) => assert.deepEqual(w.doors.map(([m]) => Math.round((m - WW - c * DW) * 10) / 10), [3.4, 6.6]));
  // the break room has a door for every row of couches
  const side = walls.find((w) => !w.alongX && near(w.at, WW - ROOM_PAD - 0.15) && w.b < plan.breakD);
  assert.equal(side.doors.length, couchRows(plan.breakD));
  // the front door is clear: no glass stands just inside it
  for (const w of walls) {
    const inFront = w.alongX
      ? w.at > plan.D - 2 && paneSpans(w.a, w.b, w.doors).some(([s, e]) => s < plan.doorX + DOOR_W / 2 && e > plan.doorX - DOOR_W / 2)
      : w.b > plan.D - 2 && Math.abs(w.at - plan.doorX) < DOOR_W / 2 + 0.3;
    assert.ok(!inFront, `nothing blocks the front door: ${JSON.stringify(w)}`);
  }
  assert.ok(plan.doorX - DOOR_W / 2 > plan.receptionX && plan.doorX + DOOR_W / 2 < plan.ex, "and it opens into reception");
}
// Chief's office adds a hall wall and a wall to reception; nothing of it reaches the front door either
{
  const plan = planOffice(real.all, { seats: 2, sizes: real.others });
  const walls = glassWalls(plan);
  assert.equal(walls.length, glassWalls(planOffice(real.others)).length + 2);
  for (const w of walls) {
    const inFront = w.alongX
      ? w.at > plan.D - 2 && paneSpans(w.a, w.b, w.doors).some(([s, e]) => s < plan.doorX + DOOR_W / 2 && e > plan.doorX - DOOR_W / 2)
      : w.b > plan.D - 2 && Math.abs(w.at - plan.doorX) < DOOR_W / 2 + 0.3;
    assert.ok(!inFront, `nothing blocks the front door: ${JSON.stringify(w)}`);
  }
  assert.ok(plan.doorX - DOOR_W / 2 > plan.receptionX && plan.doorX + DOOR_W / 2 < plan.ex);
  const side = walls.find((w) => !w.alongX && near(w.at, plan.chief.x + CHIEF_W - ROOM_PAD + 0.08));
  assert.ok(side && side.doors.length === 1 && side.at < plan.receptionX, "a door from Chief's office to reception, inside the office's own slot");
}

// ---- trees ----
for (const sizes of [[], [3, 4, 3, 11, 1, 1, 2], [12, 9, 30, 4, 1, 22, 7, 3, 15]]) {
  const { W, D, doorX } = planOffice(sizes);
  const trees = treeSpots(W, D, doorX);
  assert.deepEqual(treeSpots(W, D, doorX), trees, "the same trees every time for the same building");
  assert.ok(trees.length >= 25 && trees.length <= 90, `${trees.length} trees`);
  for (const t of trees) {
    assert.ok(t.s >= 0.8 && t.s <= 1.35);
    // a crown is about 1.35 * s across from its trunk: none reaches the walls
    assert.ok(t.x < -2.5 || t.x > W + 2.5 || t.z < -2.5 || t.z > D + 5, `a tree stands clear of the building: ${JSON.stringify(t)}`);
    if (t.z > D) assert.ok(Math.abs(t.x - doorX) > 4, "and of the path from the front door");
    // in front, where the usual view looks in over the front wall, trees stand well back
    if (t.z > D + 3 && t.x > -2 && t.x < W + 2) assert.ok(t.z >= D + 7.5);
  }
}
assert.notDeepEqual(treeSpots(39, 22, 23.5), treeSpots(49, 33.4, 28.5), "a different building has different trees");

console.log("floorplan: ok");
