// Agent HQ floor plan: the numbers the office is built from, where its glass walls stand and the ways the robots
// walk, with no drawing in it. app.js builds the office from these, and test/floorplan.mjs checks them: no pane of
// glass where a robot walks, in any size of building.

export const WW = 9; // west wing width (break room, studio)
export const DW = 10; // department room width
export const EW = 10; // east wing width (server, meeting, kitchen, restrooms)
export const SD = 7; // south strip depth (owner's office, reception)
export const OWNER_W = 9; // owner's office width; reception has the rest of the south strip
export const CHIEF_W = 7; // Chief's office width: between the owner's office and reception, when there is room
export const CHIEF_SEATS = 2; // Chief's desk, and one for the bot that answers for it
export const RECEPTION_MIN = 12; // reception keeps at least this much of the south strip
export const ROOM_PAD = 0.35; // each room sits in from its slot, leaving walkways between rooms
export const DOOR_W = 2.8; // the front door's opening
export const ROBOT_HALF = 0.45; // half a robot's width, arms included

// rows of desks that fit in a department room of depth d (matches roomDepth in planOffice)
export const deskRows = (d) => Math.max(1, Math.floor((d - 3) / 2.7) + 1);
// every slot gets a desk, so a room with one robot still looks like a working office
export const deskSlots = (members, d) => Math.max(members, deskRows(d) * 3);
// desk number i of the room whose slot starts at (x, z): three to a row
export const deskSpot = (x, z, i) => ({ x: x + 1.8 + (i % 3) * 3.2, z: z + 1.6 + Math.floor(i / 3) * 2.7 });
export const CHAIR_Z = 0.64; // a desk's chair, this far in front of the desk

// couches: rows of two in the break room (depth d), three seats each, facing the viewer
export const couchRows = (d) => Math.max(1, Math.floor((d - 3) / 2.6));
export const COUCH_X = [2.4, 6.6];
export const couchZ = (row) => 2.6 + row * 2.6;
export const COUCH_SEATS = [-1.02, 0, 1.02].map((dx) => ({ dx, dz: 0.05 }));
// more resting robots than seats: they stand in rows near the TV
export const standSpot = (i) => ({ x: 1.2 + (i % 6) * 1.2, z: 1.2 + Math.floor(i / 6) * 1.1 });

// How a robot reaches a spot without walking through furniture: along its lane (the gap behind a row of chairs, or
// in front of a couch) to its aisle, and up the aisle to the hallway. The break room's aisle is the walkway on its
// right. A robot leaves a desk chair sideways first (exitX), so it doesn't walk through the chair back.
// A desk's aisle depends on its room (x0 is where the room's slot starts). In the front row, the row on the hall,
// it is the gap to the desk's left, which leads out through a door in the hall wall. Behind the front row that gap
// would lead through the divider at the back of the next room, where that room's board hangs, so those robots walk
// their lane to the walkway on the room's left and take that to the hall. (The left column's gap is that walkway.)
export const WALKWAY = 0.2; // where robots walk in the gap on a room's left, from the start of its slot
export const deskWay = (seat, x0, front = true) => ({ aisleX: front ? seat.x - 1.6 : x0 + WALKWAY, laneZ: seat.z + 0.7, exitX: seat.x - 0.7 });
export const couchWay = (seat) => ({ aisleX: WW, laneZ: seat.z + 1.2 });
export const standWay = (spot) => ({ aisleX: WW, laneZ: spot.z });
// Chief's office: its desks stand one behind the other, Chief's first, and are reached through the door in the
// office's hall wall, down the office's left side.
const CHIEF_DOOR = 1.3; // the door's middle, from the office's left
export const chiefDesk = (plan, i) => ({ x: plan.chief.x + 4.2, z: plan.hallZ + 2.1 + i * 2.6 });
export const chiefWay = (seat, plan) => ({ aisleX: plan.chief.x + CHIEF_DOOR, laneZ: seat.z + 0.7, exitX: seat.x - 0.7 });
// the way in to a spot from the hallway, ending on the spot: [x, z] corners
export function wayIn(pos, { aisleX, laneZ, exitX }, hallZ) {
  return [[aisleX, hallZ], [aisleX, laneZ], ...(exitX != null ? [[exitX, laneZ], [exitX, pos.z]] : [[pos.x, laneZ]]), [pos.x, pos.z]];
}

// The building for these departments (how many robots each has, in room order): how many rooms across and down,
// each row's depth, and where the wings start. Depth runs back (z = 0) to front (z = D).
// chief: { seats, sizes } asks for Chief's office: `seats` robots would sit there (CHIEF_SEATS at most), and `sizes`
// is the departments without them. It is built when the building, planned that way, is wide enough to leave
// reception RECEPTION_MIN; then the plan is for `sizes` and has chief: { x, seats }. Otherwise the plan is the
// ordinary one for the first list (chief: null), and those robots keep their desks in their department.
export function planOffice(sizes, chief = null) {
  if (chief && chief.seats > 0) {
    const plan = planOffice(chief.sizes);
    const receptionX = WW + OWNER_W + CHIEF_W;
    if (plan.ex - receptionX >= RECEPTION_MIN) {
      return { ...plan, chief: { x: WW + OWNER_W, seats: Math.min(chief.seats, CHIEF_SEATS) }, receptionX, doorX: (receptionX + plan.ex) / 2 };
    }
  }
  const cols = Math.max(2, Math.min(3, sizes.length)); // at least two department slots wide
  const rows = Math.max(1, Math.ceil(sizes.length / cols));
  const roomDepth = (n) => Math.max(7, Math.ceil(n / 3) * 2.7 + 1.6);
  const rowDepths = Array.from({ length: rows }, (_, r) => Math.max(7, ...sizes.slice(r * cols, r * cols + cols).map(roomDepth)));
  const deptDepth = rowDepths.reduce((s, v) => s + v, 0);
  const D = Math.max(deptDepth + SD, 22);
  return {
    cols, rows, rowDepths, deptDepth, D,
    W: WW + cols * DW + EW,
    hallZ: deptDepth, // the walkway between the departments and the south rooms
    breakD: Math.round(D * 0.62), // the break room's depth; the studio has the rest of the west wing
    ex: WW + cols * DW, // where the east wing starts
    sD: Math.round(D * 0.28), // server room's depth
    mD: Math.round(D * 0.34), // meeting room's depth; kitchen and restrooms have the rest
    chief: null,
    receptionX: WW + OWNER_W, // where reception starts
    doorX: WW + OWNER_W + (cols * DW - OWNER_W) / 2, // the front door, in line with the reception counter
  };
}

// The divider at the back of a department room, where its board hangs: solid, no doors. It runs along x at z0 +
// DIVIDER_Z (z0 is where the room's slot starts) and stops short of the walkway on the room's left.
export const DIVIDER_Z = 0.43, DIVIDER_T = 0.12;
export const dividerSpan = (x0) => [x0 + 0.75, x0 + DW - 0.45];
// every room's divider, as walls like glassWalls gives (rooms: how many of the slots are departments)
export function dividers(plan, rooms) {
  const out = [];
  let z = 0;
  plan.rowDepths.forEach((d, r) => {
    for (let c = 0; c < plan.cols && r * plan.cols + c < rooms; c++) {
      const [a, b] = dividerSpan(WW + c * DW);
      out.push({ alongX: true, at: z + DIVIDER_Z + DIVIDER_T / 2, a, b, doors: [] });
    }
    z += d;
  });
  return out;
}

// Evenly spaced stops from a to b, about `step` apart, both ends included.
export function stops(a, b, step) {
  const n = Math.max(1, Math.round((b - a) / step));
  return Array.from({ length: n + 1 }, (_, i) => a + ((b - a) * i) / n);
}

// A glass wall from a to b with these doors (each [middle, width]): the stretches that get a pane.
export function paneSpans(a, b, doors = []) {
  const spans = [];
  let from = a;
  for (const [mid, w] of [...doors].sort((p, q) => p[0] - q[0])) {
    if (mid - w / 2 - from > 0.25) spans.push([from, mid - w / 2]);
    from = Math.max(from, mid + w / 2);
  }
  if (b - from > 0.25) spans.push([from, b]);
  return spans;
}

// The glass between the rooms: each wall runs along x (alongX) or along z, at the fixed coordinate `at`, from a to
// b, with a door wherever a robot's way crosses it. Robots walk the gaps beside the rooms, so a wall along a walkway
// stands a little inside its room, clear of them.
export function glassWalls(plan) {
  const { W, D, cols, rowDepths, deptDepth, breakD, ex, sD, mD } = plan;
  const P = ROOM_PAD, IN = P + 0.15;
  const walls = [];
  const wall = (alongX, at, a, b, doors = []) => walls.push({ alongX, at, a, b, doors });
  // west wing: the break room's side has a door at each row of couches (the lane the robots walk in on) and is open
  // by the TV, where robots stand when the couches are full; a wall with one door stands between it and the studio;
  // the studio's side has one door
  const lanes = Array.from({ length: couchRows(breakD) }, (_, r) => [couchWay({ z: couchZ(r) + COUCH_SEATS[0].dz }).laneZ, 1.3]);
  wall(false, WW - IN, lanes[0][0] - 0.65, breakD - 0.2, lanes);
  wall(true, breakD, P, WW - IN, [[WW - 1.7, 1.4]]);
  wall(false, WW - IN, breakD + 0.2, D - P, [[breakD + 1.9, 1.4]]);
  // departments: a wall on each room's right (the east wing's wall does it for the last column), running on to the
  // next row's and stopping at the last row's front, short of the hall; and the last row's front to the hall, with a
  // door at each aisle between the desks. That one starts clear of the walkway on its left, where the first aisle
  // comes down.
  let z = 0;
  rowDepths.forEach((d, r) => {
    const front = r === rowDepths.length - 1;
    for (let c = 0; c < cols; c++) {
      const x0 = WW + c * DW;
      const last = c === cols - 1;
      if (!last) wall(false, x0 + DW - IN, z + P, front ? z + d - IN : z + d + P);
      if (front) wall(true, z + d - IN, x0 + 0.75, x0 + DW - (last ? P : IN), [1, 2].map((k) => [deskWay({ x: deskSpot(x0, z, k).x, z: 0 }, x0, true).aisleX, 1.2]));
    }
    z += d;
  });
  // east wing: one wall down its length with a door to each room, and walls between the rooms
  wall(false, ex, P, D - P, [[sD / 2, 1.4], [sD + mD / 2, 1.4], [Math.max(sD + mD, deptDepth) + 2.2, 1.4]]);
  wall(true, sD, ex, W - P, [[ex + EW / 2, 1.5]]);
  wall(true, sD + mD, ex, W - P);
  // owner's office: glass to the hall (from past the walkway on its left, as far as its bookshelf) and to reception,
  // a door in each
  wall(true, deptDepth + IN, WW + 0.75, WW + 6.5, [[WW + 1.5, 1.4]]);
  wall(false, WW + OWNER_W - P + 0.08, deptDepth + IN, D - P, [[deptDepth + 2.6, 1.4]]);
  // Chief's office, when there is one: that wall is its left side (the door joins the two offices); glass to the
  // hall with the door its robots use, and glass to reception with a door
  if (plan.chief) {
    const right = plan.chief.x + CHIEF_W - P + 0.08;
    wall(true, deptDepth + IN, WW + OWNER_W - P + 0.08, right, [[plan.chief.x + CHIEF_DOOR, 1.3]]);
    wall(false, right, deptDepth + IN, D - P, [[deptDepth + 4.4, 1.4]]);
  }
  return walls;
}

// Trees around the building: the same ones every time for the same building. Rows behind, either side, and a few in
// front, well back and clear of the path, where they hide nothing of the office from the usual view. Each is where
// it stands, how big it is, which of two greens it has (alt) and how far its top leans.
export function treeSpots(W, D, doorX) {
  let seed = (Math.round(W * 31 + D * 17) >>> 0) || 1;
  const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const trees = [];
  const tree = (x, z) => {
    const s = 0.8 + rnd() * 0.55;
    trees.push({ x, z, s, alt: rnd() < 0.5, dx: (rnd() - 0.5) * s, dz: (rnd() - 0.5) * s });
  };
  for (let x = -7; x < W + 7; x += 4.3) tree(x + rnd() * 2, -4 - rnd() * 2.5); // behind, two rows
  for (let x = -5; x < W + 7; x += 6.5) tree(x + rnd() * 3, -9.5 - rnd() * 3);
  for (let z = 0.5; z < D + 3; z += 4.6) { // either side
    tree(-4.5 - rnd() * 2.5, z + rnd() * 2);
    tree(W + 4.5 + rnd() * 2.5, z + rnd() * 2);
  }
  for (let z = 3; z < D; z += 8) {
    tree(-10 - rnd() * 3, z + rnd() * 3);
    tree(W + 10 + rnd() * 3, z + rnd() * 3);
  }
  for (let x = -6; x < W + 7; x += 7.5) { // in front
    const tx = x + rnd() * 3;
    if (Math.abs(tx - doorX) > 5.5) tree(tx, D + 7.5 + rnd() * 3.5);
  }
  return trees;
}
