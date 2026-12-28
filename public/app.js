// Agent HQ — a neon 3D office for your AI agents.
// Each agent is a robot at its department desk. Idle robots stay at their desks, dimmed, and a few at a
// time take a break in the break room; robots that stopped updating wait there.
// Reads /api/status every 15 s.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
// the office's measurements, glass walls and walking routes (no drawing; test/floorplan.mjs checks them)
import {
  WW, DW, EW, OWNER_W, ROOM_PAD, DOOR_W, deskRows, deskSlots, deskSpot, CHAIR_Z, couchRows, COUCH_X, couchZ, COUCH_SEATS,
  standSpot, deskWay, couchWay, standWay, wayIn, planOffice, stops, paneSpans, glassWalls, treeSpots,
  DIVIDER_Z, DIVIDER_T, dividerSpan, CHIEF_W, CHIEF_SEATS, chiefDesk, chiefWay,
} from "./floorplan.js";

// means: what the legend along the bottom of the office says when you point at that colour
const STATES = {
  working: { label: "Working", verb: "started working", hex: "#22c55e", means: "Busy right now." },
  needs_approval: { label: "Waiting on you", verb: "is waiting on you", hex: "#f59e0b", means: "It has something for you to approve, answer or look at." },
  answered: { label: "Answered", verb: "answered", hex: "#14b8a6", means: "It finished, with nothing for you to do." },
  error: { label: "Error", verb: "hit an error", hex: "#ef4444", means: "It stopped with an error." },
  idle: { label: "Idle", verb: "went idle", hex: "#9ca3af", means: "Nothing to do right now. Idle robots are dimmed." },
  no_update: { label: "No update", verb: "stopped updating", hex: "#4b5563", means: "It was working but hasn't reported for a while. It waits in the break room." },
};
const ORDER = Object.keys(STATES);
const RESTING = new Set(["idle", "no_update"]); // dimmed, name tag hidden until you point at the robot
const BREAK_MAX = 3; // idle robots on a break at once (no_update robots always wait in the break room)
const BREAK_MS = 3 * 60_000; // who is on break changes every 3 minutes
const ROOM_COLORS = ["#14b8a6", "#f97316", "#6366f1", "#eab308", "#ec4899", "#3b82f6", "#22c55e", "#a855f7"];
const SYSTEM_COLORS = { "claude code": "#fb923c", claude: "#f5c9a3", codex: "#4ade80", git: "#fca5a5", gemini: "#8ab4f8", grok: "#e5e7eb", python: "#93c5fd", elevenlabs: "#c4b5fd" };
const systemColor = (s) => SYSTEM_COLORS[String(s).toLowerCase()] ?? "#cbd5e1";
const HANDOFF_HEX = "#c084fc"; // glowing line between a session and its subagents
const isSub = (a) => a?.detail?.kind === "subagent";
// short name for a subagent: "caveman:cavecrew-investigator" -> "cavecrew-investigator"
// the session on claude.ai/code, when Remote Control is on for it (subagents use their session's)
function liveUrl(a) {
  if (!a) return null;
  const d = isSub(a) ? app.agents.find((x) => x.id === a.detail.parent)?.detail : a.detail;
  const id = d?.rc;
  return typeof id === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(id) ? `https://claude.ai/code/${id}` : null;
}
const nameOf = (a) => (isSub(a) ? String(a.detail.type || a.name).split(":").pop().replace(/ \(subagent\)$/, "") : a.name);

// The three lightings. The second line of each is the building's glass and frames, the grounds outside (lawn,
// path, trees) and how brightly the lamps glow.
const THEMES = {
  night: { bg: 0x05070d, floor: 0x0d1a33, grid: 0x1c3862, wall: 0x0e1d3b, hemi: 0.78, sun: 0.9, bloom: 0.7, mix: 0.68, neon: 0x38bdf8, neonI: 2.6,
    sunHex: 0xcfe0ff, glass: 0x7dd3fc, glassA: 0.13, frame: 0x2c4576, grass: 0x0a2a1c, path: 0x1a2a47, trunk: 0x2b2118, tree: 0x0f5a3c, tree2: 0x0c4a45, rug: 0x1c2f5e, wood: 0x33261c, lampI: 2.1 },
  day: { bg: 0xdfe6ef, floor: 0xc6d0dc, grid: 0xaebbcc, wall: 0x9db0c8, hemi: 1.25, sun: 1.7, bloom: 0.1, mix: -0.45, neon: 0x0ea5e9, neonI: 1.2,
    sunHex: 0xfff3dc, glass: 0xd3ecff, glassA: 0.3, frame: 0x5d6b82, grass: 0x8fbf6c, path: 0xd8d2c4, trunk: 0x7a5636, tree: 0x4c9a57, tree2: 0x6aa84f, rug: 0x8fa3c4, wood: 0xb08a5e, lampI: 0.15 },
  office: { bg: 0x11161d, floor: 0x2a313b, grid: 0x394350, wall: 0x353e4b, hemi: 1.05, sun: 1.15, bloom: 0.3, mix: 0.35, neon: 0xf1f5f9, neonI: 1.6,
    sunHex: 0xffffff, glass: 0xc7d2e0, glassA: 0.16, frame: 0x4b5666, grass: 0x1f3a2a, path: 0x3c4450, trunk: 0x4a3828, tree: 0x2f6b47, tree2: 0x3b7350, rug: 0x3d4a5e, wood: 0x5c4630, lampI: 1.2 },
};

const REFRESH_MS = 15_000;
const PREVIEW = window.HQ_PREVIEW === true; // set only by the hosted demo preview
let demoSite = false; // a public demo deployment (DEMO=true, wrangler.demo.jsonc): simulated work only, see enterDemoSite
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
// phones open to the list; the 3D office is one tap away
const phoneMQ = matchMedia("(max-width: 700px)");
let isPhone = phoneMQ.matches;
document.body.classList.toggle("phone", isPhone);
const $ = (id) => document.getElementById(id);

const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage blocked */ } },
};

// Side panel width: drag its left edge (or focus it and use the arrow keys). Double-click resets.
const SIDE_DEFAULT = 360, SIDE_MIN = 300, SIDE_MAX = 1000, SCENE_MIN = 320;
const side = { want: Number(store.get("hq-side-w", "")) || SIDE_DEFAULT, now: SIDE_DEFAULT };
function applySide() {
  const main = document.querySelector(".main");
  const max = Math.max(SIDE_MIN, Math.min(SIDE_MAX, (main?.clientWidth || innerWidth) - SCENE_MIN));
  side.now = Math.round(Math.min(max, Math.max(SIDE_MIN, side.want)));
  document.documentElement.style.setProperty("--side-w", side.now + "px");
  const grip = $("panel-grip");
  if (grip) {
    grip.setAttribute("aria-valuemin", SIDE_MIN);
    grip.setAttribute("aria-valuemax", max);
    grip.setAttribute("aria-valuenow", side.now);
  }
}
function setSide(w, save) {
  side.want = w;
  applySide();
  side.want = side.now;
  if (save) store.set("hq-side-w", String(side.now));
}
(() => {
  const grip = $("panel-grip");
  if (!grip) return;
  applySide();
  addEventListener("resize", applySide);
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const right = document.querySelector(".main").getBoundingClientRect().right;
    try { grip.setPointerCapture(e.pointerId); } catch { /* fine without it */ }
    document.body.classList.add("resizing");
    const move = (ev) => setSide(right - ev.clientX, false);
    const done = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", done);
      grip.removeEventListener("pointercancel", done);
      document.body.classList.remove("resizing");
      store.set("hq-side-w", String(side.now));
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", done);
    grip.addEventListener("pointercancel", done);
  });
  grip.addEventListener("dblclick", () => setSide(SIDE_DEFAULT, true));
  grip.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 80 : 24;
    const to = { ArrowLeft: side.now + step, ArrowRight: side.now - step, Home: SIDE_MIN, End: SIDE_MAX }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    setSide(to, true);
  });
})();

const hash = location.hash.slice(1);
const app = {
  title: "Agent HQ",
  agents: [],
  events: [],
  demo: PREVIEW || new URLSearchParams(location.search).has("demo"),
  theme: THEMES[hash] ? hash : store.get("hq-theme", "night"),
  view: hash === "list" ? "list" : store.get(isPhone ? "hq-view-phone" : "hq-view", isPhone ? "list" : "3d"),
  filter: "all",
  statusFilter: "", // a header count clicked: only that status in the Team list
  find: "", // the Find box: bots whose name or room has this
  lastOk: 0,
  failed: false,
  selected: null,
  limits: {}, // desk id -> daily limit in dollars (API prices)
  defaultLimit: 0,
  overLimit: {}, // desk id -> {spent, limit}: passed its limit today
  limitStops: new Set(), // desk ids with "Stop it at the limit" on
};
if (!THEMES[app.theme]) app.theme = "night";

// ---------- small helpers ----------

// Builds DOM with textContent only, so agent names can't inject HTML.
function h(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "color") node.style.setProperty("--c", v);
    else if (k === "badge") node.style.setProperty("--b", v);
    else if (k === "width") node.style.width = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) node.append(kid);
  return node;
}
const badge = (system) => h("span", { class: "badge", badge: systemColor(system) }, system);
const stateOf = (a) => (a.state in STATES ? a.state : "idle");

function ago(ts, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const hr = Math.round(m / 60);
  return hr < 48 ? `${hr}h` : `${Math.round(hr / 24)}d`;
}
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// "2m 13s" / "1h 05m": for timers that should visibly tick
function span(ts, now = Date.now()) {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(s / 86400)}d`;
}

// A time label that keeps counting between refreshes (updated every second by tickTimes)
const live = (ts, { fmt = "ago", before = "", after = "", tag = "span", attrs = {} } = {}) =>
  h(tag, { ...attrs, class: `tick${attrs.class ? " " + attrs.class : ""}`, "data-ts": ts, "data-fmt": fmt, "data-before": before, "data-after": after },
    `${before}${(fmt === "span" ? span : ago)(ts)}${after}`);

function tickTimes() {
  if (document.hidden) return;
  const now = Date.now();
  for (const el of document.querySelectorAll(".tick[data-ts]")) {
    const ts = Number(el.dataset.ts);
    const text = `${el.dataset.before || ""}${(el.dataset.fmt === "span" ? span : ago)(ts, now)}${el.dataset.after || ""}`;
    if (el.textContent !== text) el.textContent = text;
  }
}

function groupsOf(agents) {
  const map = new Map();
  for (const a of agents) {
    if (!map.has(a.group)) map.set(a.group, []);
    map.get(a.group).push(a);
  }
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

// ======================================================================
// Renderer, camera, lights, glow
// ======================================================================

const wrap = $("scene");
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, isPhone ? 1.5 : 2)); // lighter on phones
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
wrap.prepend(renderer.domElement);

const labels = new CSS2DRenderer();
labels.domElement.className = "labels";
wrap.append(labels.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, 1, 0.5, 800);
const VIEW_DIR = new THREE.Vector3(-0.14, 1.45, 1.0).normalize(); // high front-left view
const FOCUS_DIR = new THREE.Vector3(-0.08, 0.95, 1.0).normalize(); // lower, closer view of one robot

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(512, 512), 0.75, 0.4, 0.82);
composer.addPass(bloom);
composer.addPass(new OutputPass());

const controls = new OrbitControls(camera, labels.domElement);
controls.enableDamping = !reduceMotion;
controls.minPolarAngle = 0.25;
controls.maxPolarAngle = 1.3;

const hemi = new THREE.HemisphereLight(0xcfe3ff, 0x0b1020, 0.45);
const sun = new THREE.DirectionalLight(0xffffff, 0.6);
sun.castShadow = true;
sun.shadow.mapSize.setScalar(isPhone ? 1024 : 2048); // lighter on phones
sun.shadow.bias = -0.0005;
sun.shadow.normalBias = 0.03;
scene.add(hemi, sun, sun.target);

// ---------- shared geometry and materials ----------

const G = {
  box: new THREE.BoxGeometry(1, 1, 1),
  cyl: new THREE.CylinderGeometry(0.5, 0.5, 1, 24),
  ball: new THREE.SphereGeometry(0.5, 20, 14),
  lamp: new THREE.SphereGeometry(0.07, 12, 10),
  // robot parts
  torso: new RoundedBoxGeometry(0.46, 0.44, 0.34, 3, 0.11),
  head: new RoundedBoxGeometry(0.44, 0.34, 0.38, 3, 0.09),
  face: new THREE.PlaneGeometry(0.34, 0.2),
  eye: new RoundedBoxGeometry(0.075, 0.075, 0.03, 2, 0.02),
  emblem: new THREE.CylinderGeometry(0.075, 0.075, 0.02, 20),
  arm: new THREE.CapsuleGeometry(0.055, 0.24, 4, 10),
  leg: new THREE.CapsuleGeometry(0.065, 0.16, 4, 10),
  // couch parts
  couchBase: new RoundedBoxGeometry(3.3, 0.32, 1.0, 3, 0.08),
  cushion: new RoundedBoxGeometry(1.0, 0.14, 0.84, 3, 0.06),
  couchBack: new RoundedBoxGeometry(3.3, 0.66, 0.3, 3, 0.1),
  couchArm: new RoundedBoxGeometry(0.3, 0.55, 1.05, 3, 0.1),
  ring: new THREE.RingGeometry(0.55, 0.7, 40),
  // the grounds: few sides, since there are dozens of trees
  trunk: new THREE.CylinderGeometry(0.4, 0.5, 1, 7),
  crown: new THREE.IcosahedronGeometry(0.5, 1),
  post: new THREE.CylinderGeometry(0.5, 0.5, 1, 8),
};
// The lawn fades out toward its edge, so it meets the background in every lighting.
const LAWN_FADE = (() => {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d");
  g.fillStyle = "#000";
  g.fillRect(0, 0, 256, 256);
  const fade = g.createRadialGradient(128, 128, 58, 128, 128, 127);
  fade.addColorStop(0, "#fff");
  fade.addColorStop(1, "#000");
  g.fillStyle = fade;
  g.fillRect(0, 0, 256, 256);
  return new THREE.CanvasTexture(c);
})();
const M = {
  lawn: new THREE.MeshStandardMaterial({ color: 0x0a2a1c, roughness: 1, transparent: true, alphaMap: LAWN_FADE, depthWrite: false }),
  desk: new THREE.MeshStandardMaterial({ color: 0x1b2333, roughness: 0.6 }),
  dark: new THREE.MeshStandardMaterial({ color: 0x0b0f17, roughness: 0.4 }),
  white: new THREE.MeshStandardMaterial({ color: 0xe8eef7, roughness: 0.5 }),
  couch: new THREE.MeshStandardMaterial({ color: 0x4f52d4, roughness: 0.8 }),
  cushion: new THREE.MeshStandardMaterial({ color: 0x7b82f0, roughness: 0.85 }),
  robot: new THREE.MeshStandardMaterial({ color: 0xb9c2f2, roughness: 0.45, emissive: 0x2a3060, emissiveIntensity: 0.45 }),
  face: new THREE.MeshStandardMaterial({ color: 0x070b16, roughness: 0.2 }),
  key: new THREE.MeshStandardMaterial({ color: 0x9aa6bd, roughness: 0.6 }),
  pot: new THREE.MeshStandardMaterial({ color: 0x1f2937, roughness: 0.7 }),
  leaf: new THREE.MeshStandardMaterial({ color: 0x0f766e, roughness: 0.8 }),
  leaf2: new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.8 }),
  rack: new THREE.MeshStandardMaterial({ color: 0x0d1420, roughness: 0.5 }),
  meeting: new THREE.MeshStandardMaterial({ color: 0x2563eb, roughness: 0.6 }),
  book: ["#ef4444", "#3b82f6", "#eab308", "#22c55e", "#a855f7"].map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.7 })),
  led: ["#22d3ee", "#22c55e", "#60a5fa", "#22d3ee", "#22c55e", "#60a5fa"].map((c) => new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 2 })),
  floor: new THREE.MeshStandardMaterial({ color: 0x0a1428, roughness: 0.9 }),
  wall: new THREE.MeshStandardMaterial({ color: 0x0b1832, roughness: 0.8 }),
  neon: new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 3.2 }),
  alert: new THREE.MeshStandardMaterial({ color: 0xf59e0b, emissive: 0xf59e0b, emissiveIntensity: 2.2 }), // the "!" over a robot waiting on you
  grid: new THREE.LineBasicMaterial({ color: 0x183056, transparent: true, opacity: 0.7 }),
  // the building's glass and frames, and the grounds; applyTheme colours them for each lighting
  glass: new THREE.MeshStandardMaterial({ color: 0x7dd3fc, roughness: 0.12, transparent: true, opacity: 0.11, depthWrite: false }),
  frame: new THREE.MeshStandardMaterial({ color: 0x22355c, roughness: 0.45, metalness: 0.25 }),
  rug: new THREE.MeshStandardMaterial({ color: 0x1c2f5e, roughness: 0.95 }),
  wood: new THREE.MeshStandardMaterial({ color: 0x33261c, roughness: 0.7 }),
  felt: new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.9 }),
  screenGlow: new THREE.MeshStandardMaterial({ color: 0x0b1a33, emissive: 0x3b82f6, emissiveIntensity: 0.9, roughness: 0.3 }),
  pane: new THREE.MeshStandardMaterial({ color: 0x16284a, emissive: 0xffd9a0, emissiveIntensity: 0.5, roughness: 0.25 }), // the back wall's windows, from outside
  lamp: new THREE.MeshStandardMaterial({ color: 0xfff1c9, emissive: 0xffd37a, emissiveIntensity: 2.6 }),
  path: new THREE.MeshStandardMaterial({ color: 0x1a2a47, roughness: 0.95 }),
  trunk: new THREE.MeshStandardMaterial({ color: 0x2b2118, roughness: 0.9 }),
  tree: new THREE.MeshStandardMaterial({ color: 0x0f5a3c, roughness: 0.9 }),
  tree2: new THREE.MeshStandardMaterial({ color: 0x0c4a45, roughness: 0.9 }),
};
const PACKET_GEO = new THREE.SphereGeometry(0.075, 12, 8);
const SHARED_GEO = new Set([...Object.values(G), PACKET_GEO]);
const SHARED_MAT = new Set(Object.values(M).flat());

// Fake code that scrolls on working robots' monitors. One drawing; four copies scroll at different speeds.
const CODE_TEX = (() => {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 256;
  const g = c.getContext("2d");
  g.fillStyle = "#03060d";
  g.fillRect(0, 0, 256, 256);
  const colors = ["#93c5fd", "#f9a8d4", "#86efac", "#fcd34d", "#cbd5e1", "#c4b5fd"];
  let indent = 0;
  for (let y = 6; y < 256; y += 10) {
    if (Math.random() < 0.12) continue; // a blank line
    indent = Math.max(0, Math.min(4, indent + (Math.random() < 0.3 ? 1 : Math.random() < 0.3 ? -1 : 0)));
    let x = 10 + indent * 14;
    for (let w = 1 + Math.floor(Math.random() * 4); w > 0 && x < 236; w--) {
      const len = Math.min(12 + Math.random() * 40, 246 - x);
      g.fillStyle = colors[Math.floor(Math.random() * colors.length)];
      g.fillRect(x, y, len, 5);
      x += len + 6;
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 0.45);
  return tex;
})();
const CODE_TEXES = [0, 1, 2, 3].map((i) => {
  const t = CODE_TEX.clone(); // shares the drawing
  t.offset.y = i * 0.25;
  return t;
});

function mesh(geo, mat, x, y, z, sx = 1, sy = 1, sz = 1, shadow = true) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.scale.set(sx, sy, sz);
  m.castShadow = shadow;
  m.receiveShadow = true;
  return m;
}
// a box given by its min corner and size, sitting on y0
const block = (parent, mat, x, z, w, d, y0, hgt, shadow = true) =>
  parent.add(mesh(G.box, mat, x + w / 2, y0 + hgt / 2, z + d / 2, w, hgt, d, shadow));

function tagObject(el, x, y, z, cx = 0.5, cy = 0.5) {
  const o = new CSS2DObject(el);
  o.position.set(x, y, z);
  o.center.set(cx, cy);
  return o;
}

// ======================================================================
// Office layout
// ======================================================================

let office = new THREE.Group();
scene.add(office);
let extent = new THREE.Box3(new THREE.Vector3(-10, 0, -10), new THREE.Vector3(10, 2, 10));
const bots = new Map(); // agent id -> robot
let roomFloors = []; // { mat, base } re-tinted per theme
let roomNeons = []; // colored edge strips
let roomTags = []; // room names stay on top of robot labels
let breakSeats = [];
let puffs = []; // smoke from robots that hit an error
let ambientScreens = []; // empty desks' monitors, glowing softly in the room's color
let hallZ = 0;
let sign = null;
let layoutKey = "";
let firstPlacement = true;

function zone(parent, x, z, w, d, color, name, small = false, floor = null) {
  x += ROOM_PAD; z += ROOM_PAD; w -= ROOM_PAD * 2; d -= ROOM_PAD * 2;
  const base = new THREE.Color(color);
  const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(floor ?? color), roughness: 0.85 });
  roomFloors.push({ mat, base: new THREE.Color(floor ?? color), fixed: !!floor });
  block(parent, mat, x + 0.05, z + 0.05, w - 0.1, d - 0.1, 0, 0.06, false);
  const neon = new THREE.MeshStandardMaterial({ color: base, emissive: base, emissiveIntensity: 2.2 });
  roomNeons.push(neon);
  const t = 0.07;
  block(parent, neon, x, z, w, t, 0.06, 0.05, false); // back edge
  block(parent, neon, x, z + d - t, w, t, 0.06, 0.05, false); // front edge
  block(parent, neon, x, z, t, d, 0.06, 0.05, false); // left edge
  block(parent, neon, x + w - t, z, t, d, 0.06, 0.05, false); // right edge
  if (name) {
    const el = h("div", { class: small ? "room-tag small" : "room-tag", color }, name);
    roomTags.push(el);
    parent.add(tagObject(el, x + w / 2, 0.2, z + d - (small ? 0.1 : 0.3)));
  }
}

function plant(parent, x, z, s = 1) {
  parent.add(mesh(G.cyl, M.pot, x, 0.25 * s, z, 0.5 * s, 0.5 * s, 0.5 * s));
  parent.add(mesh(G.ball, M.leaf, x, 0.75 * s, z, 0.9 * s, 1.0 * s, 0.9 * s));
}

// desk with the monitor at the back, chair in front (toward the viewer)
function desk(parent, x, z, chairColor) {
  block(parent, M.desk, x - 0.85, z - 0.45, 1.7, 0.85, 0.72, 0.07);
  block(parent, M.desk, x - 0.8, z - 0.4, 0.08, 0.75, 0, 0.72);
  block(parent, M.desk, x + 0.72, z - 0.4, 0.08, 0.75, 0, 0.72);
  block(parent, M.dark, x - 0.05, z - 0.33, 0.1, 0.1, 0.79, 0.2);
  block(parent, M.dark, x - 0.45, z - 0.38, 0.9, 0.06, 0.95, 0.5);
  const screenMat = new THREE.MeshStandardMaterial({ color: 0x05080f, emissive: 0x000000, roughness: 0.3 });
  const screen = mesh(new THREE.PlaneGeometry(0.82, 0.42), screenMat, x, 1.2, z - 0.315, 1, 1, 1, false);
  parent.add(screen);
  block(parent, M.key, x - 0.3, z - 0.12, 0.6, 0.18, 0.79, 0.025); // keyboard
  parent.add(mesh(G.cyl, M.white, x + 0.55, 0.84, z - 0.1, 0.12, 0.12, 0.12)); // mug
  const chair = chairMat(chairColor);
  block(parent, chair, x - 0.28, z + 0.38, 0.56, 0.52, 0.4, 0.08);
  block(parent, chair, x - 0.28, z + 0.86, 0.56, 0.08, 0.48, 0.55);
  block(parent, M.dark, x - 0.04, z + 0.6, 0.08, 0.08, 0, 0.4);
  return { screenMat, seat: new THREE.Vector3(x, 0.46, z + CHAIR_Z), face: 0 }; // robot sits facing the monitor
}

// one material per chair color, so a room's chairs merge into one mesh (cleared on every rebuild)
const chairMats = new Map();
function chairMat(color) {
  const key = new THREE.Color(color).getHexString();
  if (!chairMats.has(key)) chairMats.set(key, new THREE.MeshStandardMaterial({ color: new THREE.Color(color), roughness: 0.7 }));
  return chairMats.get(key);
}

// A canvas drawn as a screen: a plane facing the viewer, its picture redrawn by `draw` when it changes.
function canvasScreen(parent, cx, cy, z, pw, ph, cw, chh) {
  const canvas = document.createElement("canvas");
  canvas.width = cw; canvas.height = chh;
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.MeshBasicMaterial({ map: tex });
  mat.color.setScalar(0.82); // keeps white text from blooming into a blur
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(pw, ph), mat);
  plane.position.set(cx, cy, z);
  parent.add(plane);
  return { canvas, tex, g: canvas.getContext("2d"), mat, plane };
}
const font = (weight, px) => `${weight} ${px}px Inter, 'Segoe UI', sans-serif`;

function couch(parent, x, z) {
  parent.add(mesh(G.couchBase, M.couch, x, 0.2, z));
  parent.add(mesh(G.couchBack, M.couch, x, 0.68, z - 0.42));
  for (const sx of [-1, 1]) parent.add(mesh(G.couchArm, M.couch, x + sx * 1.62, 0.5, z - 0.02));
  for (const dx of [-1.02, 0, 1.02]) parent.add(mesh(G.cushion, M.cushion, x + dx, 0.43, z + 0.04));
  return COUCH_SEATS.map(({ dx, dz }) => ({ pos: new THREE.Vector3(x + dx, 0.5, z + dz), face: Math.PI })); // facing the viewer
}

function buildBreakRoom(parent, d) {
  zone(parent, 0, 0, WW, d, "#f472b6", "Break Room", false, "#1b2656");
  // TV on the back wall
  block(parent, M.dark, 3.2, 0.2, 2.6, 0.08, 1.05, 0.85);
  tvScreen = canvasScreen(parent, 4.5, 1.475, 0.3, 2.4, 0.71, 512, 152); // live counts, see drawTv
  tvScreen.key = "";
  clickScreens.push({ mesh: tvScreen.plane, tab: "tab-checkup" }); // click the TV: the Inbox
  drawTv();
  // bookshelf against the back wall, left of the TV
  const sx = 0.8, sz = 0.45, sw = 2.0;
  block(parent, M.desk, sx, sz, sw, 0.06, 0, 1.6); // back panel
  for (const px of [sx, sx + sw - 0.06]) block(parent, M.desk, px, sz, 0.06, 0.42, 0, 1.6); // sides
  for (let s = 0; s < 4; s++) block(parent, M.desk, sx, sz, sw, 0.42, s * 0.52, 0.04); // shelves
  for (let s = 0; s < 3; s++) {
    for (let i = 0; i < 6; i++) block(parent, M.book[(i + s * 2) % M.book.length], sx + 0.12 + i * 0.3, sz + 0.1, 0.2, 0.28, s * 0.52 + 0.04, 0.32 + ((i + s) % 3) * 0.05);
  }
  // couches in rows, facing the viewer
  const rows = couchRows(d);
  block(parent, M.rug, 0.6, couchZ(0) - 0.7, WW - 1.3, couchZ(rows - 1) - couchZ(0) + 2.5, 0.06, 0.02, false);
  for (let r = 0; r < rows; r++) {
    for (const cx of COUCH_X) breakSeats.push(...couch(parent, cx, couchZ(r)));
    // a side table with a lamp between the two couches
    block(parent, M.wood, 4.28, couchZ(r) - 0.3, 0.44, 0.44, 0, 0.46);
    parent.add(mesh(G.lamp, M.lamp, 4.5, 0.6, couchZ(r) - 0.08, 1.7, 1.7, 1.7, false));
  }
  // vending machine against the back wall, right of the TV
  block(parent, M.dark, 6.3, 0.3, 1.0, 0.7, 0, 1.75);
  block(parent, M.screenGlow, 6.38, 1.0, 0.62, 0.02, 0.45, 1.15, false);
  plant(parent, 0.7, d - 0.8, 0.9);
  plant(parent, WW - 0.7, 0.8, 0.9);
  block(parent, M.white, WW - 1.1, d - 1.4, 0.5, 0.5, 0, 1.2); // water cooler
}

function buildStudio(parent, z, d) {
  zone(parent, 0, z, WW, d, "#22c55e", "Studio", true);
  for (const [lx, lz] of [[1.6, z + 1.4], [6.8, z + 1.6]]) {
    parent.add(mesh(G.cyl, M.dark, lx, 0.9, lz, 0.06, 1.8, 0.06));
    const light = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 1.6 });
    block(parent, light, lx - 0.3, lz - 0.05, 0.6, 0.1, 1.8, 0.45);
  }
  parent.add(mesh(G.cyl, M.dark, 4.4, 0.6, z + d - 1.6, 0.05, 1.2, 0.05)); // camera tripod
  block(parent, M.dark, 4.15, z + d - 1.85, 0.5, 0.4, 1.2, 0.32);
  block(parent, M.desk, 3.2, z + 1.0, 2.4, 1.0, 0, 0.75); // presenter desk
  // green backdrop behind it, on two stands
  block(parent, M.felt, 2.3, z + 0.6, 4.2, 0.06, 0.25, 1.75);
  for (const px of [2.3, 6.44]) block(parent, M.dark, px, z + 0.58, 0.06, 0.1, 0, 2.05);
}

function buildOwnerOffice(parent, x, z, d) {
  zone(parent, x, z, OWNER_W, d, "#eab308", "Owner's Office");
  block(parent, M.desk, x + 2.5, z + 1.8, 3.6, 1.4, 0, 0.8);
  block(parent, M.dark, x + 3.9, z + 3.6, 0.8, 0.8, 0, 1.2);
  for (let i = 0; i < 14; i++) block(parent, M.book[i % M.book.length], x + 6.7 + (i % 7) * 0.28, z + 0.3 + Math.floor(i / 7) * 0.0, 0.22, 0.5, 0.05 + Math.floor(i / 7) * 0.75, 0.62);
  block(parent, M.desk, x + 6.6, z + 0.2, 2.1, 0.7, 0, 0.04);
  block(parent, M.desk, x + 6.6, z + 0.2, 2.1, 0.7, 0.72, 0.04);
  plant(parent, x + 0.8, z + d - 0.8);
  block(parent, M.rug, x + 1.5, z + 1.1, 5.6, 3.9, 0.06, 0.02, false);
  block(parent, M.dark, x + 3.75, z + 2.2, 1.1, 0.07, 0.86, 0.6); // the owner's screen, facing the chair
  block(parent, M.screenGlow, x + 3.8, z + 2.27, 1.0, 0.01, 0.9, 0.52, false);
  for (const gx of [x + 3.0, x + 5.1]) { // two chairs for visitors, across the desk
    block(parent, M.wood, gx, z + 1.05, 0.5, 0.5, 0.38, 0.08);
    block(parent, M.wood, gx, z + 1.0, 0.5, 0.08, 0.46, 0.5);
    block(parent, M.dark, gx + 0.21, z + 1.26, 0.08, 0.08, 0, 0.38);
  }
  parent.add(mesh(G.post, M.frame, x + 8.0, 0.8, z + d - 0.9, 0.07, 1.6, 0.07)); // floor lamp
  parent.add(mesh(G.lamp, M.lamp, x + 8.0, 1.65, z + d - 0.9, 2.4, 2.4, 2.4, false));
}

// Who sits in Chief's office: Chief, and the bot of its room that answers for it ("Chief asks").
function chiefCrew(agents) {
  const chief = agents.find((a) => a.id === "chief") || agents.find((a) => a.name === "Chief");
  if (!chief) return [];
  return [chief, ...agents.filter((a) => a !== chief && a.group === chief.group && /^chief\b/i.test(a.name))].slice(0, CHIEF_SEATS);
}

// Chief's office, between yours and reception: its desks, and its latest brief on a screen facing them.
let chiefScreen = null;
const CHIEF_HEX = "#a78bfa";
function buildChiefOffice(parent, plan, crew, d) {
  const x = plan.chief.x, z = plan.hallZ;
  zone(parent, x, z, CHIEF_W, d, CHIEF_HEX, "Chief's Office");
  block(parent, M.dark, x + 2.5, z + 0.8, 3.4, 0.08, 0.85, 1.45); // the screen's frame, on two legs
  for (const px of [x + 2.9, x + 5.42]) block(parent, M.dark, px, z + 0.8, 0.08, 0.08, 0, 0.85);
  chiefScreen = canvasScreen(parent, x + 4.2, 1.575, z + 0.89, 3.24, 1.29, 512, 204);
  chiefScreen.key = "";
  clickScreens.push({ mesh: chiefScreen.plane, tab: "tab-chief" }); // click the screen: the Chief tab
  drawChiefScreen();
  block(parent, M.rug, x + 2.2, z + 1.3, 4.0, Math.min(d - 2.0, 5.2), 0.06, 0.02, false);
  const seats = crew.slice(0, plan.chief.seats).map((agent, i) => {
    const at = chiefDesk(plan, i);
    const dsk = desk(parent, at.x, at.z, CHIEF_HEX);
    return { agent, ...dsk, way: chiefWay(dsk.seat, plan) };
  });
  plant(parent, x + CHIEF_W - 1.0, z + d - 0.9, 0.8); // front corner, clear of the way in down the left side
  parent.add(mesh(G.post, M.frame, x + 6.15, 0.8, z + 1.0, 0.07, 1.6, 0.07)); // floor lamp beside the screen
  parent.add(mesh(G.lamp, M.lamp, x + 6.15, 1.65, z + 1.0, 2.4, 2.4, 2.4, false));
  return seats;
}

// The screen in Chief's office: its latest brief's "Needs you" lines (or its first lines) and when it was written.
function drawChiefScreen() {
  if (!chiefScreen) return;
  const brief = chiefView.data?.brief;
  const lines = brief ? briefLines(brief.body, 4) : [];
  const when = brief ? new Date(brief.ts).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : "";
  const key = JSON.stringify([brief?.id ?? null, lines, when]);
  if (key === chiefScreen.key) return;
  chiefScreen.key = key;
  const { g, canvas: c, tex } = chiefScreen;
  g.fillStyle = "#0b0f1f";
  g.fillRect(0, 0, c.width, c.height);
  g.textBaseline = "alphabetic";
  g.textAlign = "left";
  g.font = font(700, 15);
  g.fillStyle = "#c4b5fd";
  g.fillText("CHIEF'S BRIEF", 16, 26);
  g.textAlign = "right";
  g.fillStyle = "#94a3b8";
  g.fillText(when, c.width - 16, 26);
  g.textAlign = "left";
  g.font = font(600, 17);
  (brief ? (lines.length ? lines : ["Nothing needs you"]) : ["No brief yet"]).forEach((l, i) => {
    let t = l;
    while (g.measureText(t).width > c.width - 32 && t.length > 8) t = t.slice(0, -2);
    if (t !== l) t = t.replace(/.$/, "\u2026");
    g.fillStyle = i === 0 ? "#e2e8f0" : "#94a3b8";
    g.fillText(t, 16, 64 + i * 36);
  });
  tex.needsUpdate = true;
}

function buildReception(parent, x, z, w, d) {
  const cx = x + w / 2;
  const glow = new THREE.MeshStandardMaterial({ color: 0xdbeafe, emissive: 0x93c5fd, emissiveIntensity: 0.35 });
  block(parent, glow, cx - 2.2, z + d / 2 - 0.5, 4.4, 1.0, 0, 0.95);
  const el = h("div", { class: "room-tag small", color: "#fbbf24" }, "Reception");
  parent.add(tagObject(el, cx, 0.2, z + d - 0.1));
  // sign
  const c = document.createElement("canvas");
  c.width = 1024; c.height = 160;
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false });
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(6.4, 1.0), mat);
  plane.position.set(cx, 2.0, z + d / 2 - 0.6);
  parent.add(plane);
  sign = { canvas: c, tex, mat, text: "" };
  drawSign();
  plant(parent, x + 1, z + d - 1);
  plant(parent, x + w - 1, z + 1);
  plant(parent, x + w - 1, z + d - 1);
  if (w >= 13) { // a couch, a rug and a low table to wait at, left of the counter (closer to the wall when it's narrow)
    const wx = x + (w >= 16 ? 4.3 : 2.75);
    block(parent, M.rug, wx - 2.3, z + 1.5, 4.6, 3.4, 0, 0.02, false);
    couch(parent, wx, z + 2.3);
    block(parent, M.wood, wx - 0.8, z + 3.5, 1.6, 0.7, 0, 0.36);
  }
}

function drawSign() {
  if (!sign) return;
  const text = app.title.toUpperCase();
  sign.text = text;
  const g = sign.canvas.getContext("2d");
  g.clearRect(0, 0, 1024, 160);
  g.font = "800 92px Inter, 'Segoe UI', sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.shadowColor = "#38bdf8";
  g.shadowBlur = 24;
  g.fillStyle = "#e0f2fe";
  g.fillText(text, 512, 84);
  sign.tex.needsUpdate = true;
}

function buildServerRoom(parent, x, z, d) {
  zone(parent, x, z, EW, d, "#22d3ee", "Server Room", true);
  const rack = (n, rx, rz, hgt) => {
    block(parent, M.rack, rx, rz, 1.1, 1.0, 0, hgt);
    const rows = Math.floor((hgt - 0.3) / 0.25);
    for (let k = 0; k < rows * 3; k++) {
      const led = M.led[(n * 2 + k * 5 + Math.floor(k / 3)) % M.led.length];
      block(parent, led, rx + 0.15 + (k % 3) * 0.3, rz + 1.01, 0.12, 0.02, 0.25 + Math.floor(k / 3) * 0.25, 0.05, false);
    }
  };
  for (let i = 0; i < 5; i++) rack(i, x + 1 + i * 1.7, z + 0.6, 2.0);
  if (d >= 7) for (let i = 0; i < 4; i++) rack(i + 5, x + 1.85 + i * 1.7, z + d - 2.6, 1.3); // a shorter row in front
}

function buildMeetingRoom(parent, x, z, d) {
  zone(parent, x, z, EW, d, "#3b82f6", "Meeting Room", true);
  const cx = x + EW / 2, cz = z + d / 2;
  parent.add(mesh(G.cyl, M.white, cx, 0.75, cz, 3.4, 0.08, 2.2));
  parent.add(mesh(G.cyl, M.dark, cx, 0.37, cz, 0.3, 0.74, 0.3));
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    block(parent, M.meeting, cx + Math.cos(a) * 2.3 - 0.25, cz + Math.sin(a) * 1.6 - 0.25, 0.5, 0.5, 0.4, 0.5);
  }
  if (d >= 6.5) { // a screen on a stand at the head of the table
    block(parent, M.dark, cx - 1.5, z + 0.8, 3.0, 0.08, 0.85, 1.25);
    block(parent, M.screenGlow, cx - 1.42, z + 0.88, 2.84, 0.01, 0.92, 1.11, false);
    for (const px of [cx - 1.0, cx + 0.92]) block(parent, M.dark, px, z + 0.8, 0.08, 0.08, 0, 0.85);
  }
}

function buildKitchen(parent, x, z, w, d) {
  zone(parent, x, z, w, d, "#a5b4fc", "Kitchen", true);
  block(parent, M.white, x + 0.4, z + 0.4, w - 0.8, 0.7, 0, 0.95);
  block(parent, M.white, x + 0.4, z + 0.4, 0.8, 1.0, 0, 1.9); // fridge
  block(parent, M.dark, x + 1.6, z + 0.5, 0.42, 0.42, 0.95, 0.5); // coffee machine, its light on
  block(parent, M.led[1], x + 1.75, z + 0.92, 0.1, 0.02, 1.3, 0.05, false);
  block(parent, M.key, x + 2.5, z + 0.5, 0.7, 0.45, 0.95, 0.38); // microwave
  parent.add(mesh(G.cyl, M.white, x + w / 2, 0.75, z + d - 1.8, 1.5, 0.06, 1.5));
  for (const [dx, dz] of [[-1.1, 0], [1.1, 0], [0, -1.1], [0, 1.1]]) block(parent, M.dark, x + w / 2 + dx - 0.2, z + d - 1.8 + dz - 0.2, 0.4, 0.4, 0, 0.45);
}

function buildRestrooms(parent, x, z, w, d) {
  zone(parent, x, z, w, d, "#94a3b8", "Restrooms", true);
  for (let i = 0; i < 3; i++) block(parent, M.white, x + 0.4 + i * 1.3, z + 0.3, 0.06, 1.6, 0, 1.4);
  block(parent, M.white, x + 0.4, z + 0.3, 3.9, 0.06, 0, 1.4);
  block(parent, M.white, x + 0.5, z + d - 1.0, w - 1.0, 0.5, 0, 0.85); // sinks
}

// front: the room is in the row on the hall (its robots leave by the doors in the hall wall; see deskWay)
function buildDepartment(parent, x, z, d, name, color, members, front) {
  zone(parent, x, z, DW, d, color, name);
  const back = new THREE.MeshStandardMaterial({ color: 0x0b1424, roughness: 0.8 });
  // the divider at the back, where the room's board hangs; it stops short of the walkway on the room's left
  const [divA, divB] = dividerSpan(x);
  block(parent, back, divA, z + DIVIDER_Z, divB - divA, DIVIDER_T, 0, 1.0);
  if (/^money$/i.test(name)) buildMoneyScreen(parent, x, z);
  else if (/^goodpicks$/i.test(name) || boardsIn(roomKey(name)).length) buildBoardScreen(parent, x, z, roomKey(name));
  // every slot gets a desk, so a room with one robot still looks like a working office
  const slots = deskSlots(members.length, d);
  const spare = new THREE.Color(color).multiplyScalar(0.55); // empty desks' chairs, a shade darker
  const seats = [];
  for (let i = 0; i < slots; i++) {
    const at = deskSpot(x, z, i);
    const agent = members[i];
    if (agent) {
      const dsk = desk(parent, at.x, at.z, color);
      seats.push({ agent, ...dsk, way: deskWay(dsk.seat, x, front) });
    } else {
      ambientDesk(desk(parent, at.x, at.z, spare), color);
    }
  }
  plant(parent, x + 0.95, z + d - 0.75, 0.8); // front corners, clear of the walking lanes
  plant(parent, x + DW - 0.95, z + d - 0.75, 0.8);
  return seats;
}

// ---------- live screens: the break room TV and the Money room's P&L board ----------

let tvScreen = null;
let moneyScreen = null;
let clickScreens = []; // { mesh, tab }: screens you can click to open a side-panel tab
// Chief's tab: its latest brief and your questions (GET /api/chief); here because the TV reads it too
const chiefView = { data: null, at: 0, error: "", note: "", sending: false, key: "" };

// The TV: how many robots are working, waiting on you, done and broken, and who needs you. Redrawn on each
// refresh and once a minute for the clock.
// Every other 15 seconds, when Chief has written one, it shows Chief's latest brief instead.
function drawTv() {
  if (!tvScreen) return;
  const brief = chiefView.data?.brief;
  if (brief && Math.floor(Date.now() / 15_000) % 2 === 1) return drawTvBrief(brief);
  const list = app.agents.filter((a) => !isSub(a));
  const count = (st) => list.filter((a) => stateOf(a) === st).length;
  const cells = [["working", "Working"], ["needs_approval", "Waiting"], ["answered", "Done"], ["error", "Error"]].map(([st, label]) => [st, label, count(st)]);
  const waiting = list.filter((a) => stateOf(a) === "needs_approval").map((a) => nameOf(a));
  const now = new Date();
  const time = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const key = JSON.stringify(["office", cells, waiting, time]);
  if (key === tvScreen.key) return;
  tvScreen.key = key;
  const { g, canvas: c, tex } = tvScreen;
  g.fillStyle = "#061226";
  g.fillRect(0, 0, c.width, c.height);
  g.textBaseline = "alphabetic";
  g.font = font(700, 15);
  g.fillStyle = "#7dd3fc";
  g.fillText("OFFICE NOW", 16, 24);
  g.textAlign = "right";
  g.fillStyle = "#94a3b8";
  g.fillText(time, c.width - 16, 24);
  g.textAlign = "left";
  cells.forEach(([st, label, n], i) => {
    const x = 16 + i * 124;
    g.font = font(800, 46);
    g.fillStyle = n ? STATES[st].hex : "#334155";
    g.fillText(String(n), x, 84);
    g.font = font(600, 16);
    g.fillStyle = "#94a3b8";
    g.fillText(label, x, 106);
  });
  g.font = font(600, 17);
  g.fillStyle = waiting.length ? STATES.needs_approval.hex : "#64748b";
  let line = waiting.length ? `Needs you: ${waiting.join(", ")}` : "Nothing needs you";
  while (g.measureText(line).width > c.width - 32 && line.length > 12) line = line.slice(0, -2);
  if (line !== (waiting.length ? `Needs you: ${waiting.join(", ")}` : "Nothing needs you")) line = line.replace(/.$/, "\u2026");
  g.fillText(line, 16, 138);
  tex.needsUpdate = true;
}

// Chief's brief on the TV: its "Needs you" lines (or its first lines), as many as fit
function briefLines(body, n = 3) {
  const lines = String(body || "").split("\n").map((l) => l.replace(/[*`_#>]/g, "").replace(/^\s*[-+]\s*/, "").trim()).filter(Boolean);
  const at = lines.findIndex((l) => /^needs you/i.test(l));
  const pick = at >= 0 ? lines.slice(at).map((l, i) => (i === 0 ? l.replace(/^needs you\s*[-:]?\s*/i, "") : l)).filter(Boolean) : lines;
  const end = pick.findIndex((l, i) => i > 0 && /^(i handled|agents|handoffs|ready to ship|week in review)\b/i.test(l));
  return (end > 0 ? pick.slice(0, end) : pick).slice(0, n);
}
function drawTvBrief(brief) {
  const lines = briefLines(brief.body);
  const when = new Date(brief.ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const key = JSON.stringify(["brief", brief.id, lines]);
  if (key === tvScreen.key) return;
  tvScreen.key = key;
  const { g, canvas: c, tex } = tvScreen;
  g.fillStyle = "#0b0f1f";
  g.fillRect(0, 0, c.width, c.height);
  g.textBaseline = "alphabetic";
  g.font = font(700, 15);
  g.fillStyle = "#c4b5fd";
  g.fillText("CHIEF'S BRIEF", 16, 24);
  g.textAlign = "right";
  g.fillStyle = "#94a3b8";
  g.fillText(when, c.width - 16, 24);
  g.textAlign = "left";
  g.font = font(600, 17);
  (lines.length ? lines : ["Nothing needs you"]).forEach((l, i) => {
    let t = l;
    while (g.measureText(t).width > c.width - 32 && t.length > 8) t = t.slice(0, -2);
    if (t !== l) t = t.replace(/.$/, "\u2026");
    g.fillStyle = i === 0 ? "#e2e8f0" : "#94a3b8";
    g.fillText(t, 16, 58 + i * 32);
  });
  tex.needsUpdate = true;
}

// The Money room's board: this month's and all-time net, bets won-lost and open bets from your P&L
// ledger (GET /api/money, refreshed every 5 minutes), with a ticker of systems, open bets and results.
function buildMoneyScreen(parent, x, z) {
  block(parent, M.dark, x + 1.9, z + 0.43, 6.2, 0.1, 1.0, 1.75); // the board's frame, on the partition
  moneyScreen = {
    head: canvasScreen(parent, x + 5, 1.98, z + 0.54, 6.0, 1.36, 1024, 232),
    tick: canvasScreen(parent, x + 5, 1.17, z + 0.54, 6.0, 0.28, 4096, 48),
    key: "",
  };
  moneyScreen.room = { x, z };
  // click the board: up close first, then the Money tab
  for (const part of [moneyScreen.head, moneyScreen.tick]) clickScreens.push({ mesh: part.plane, board: "money", tab: "tab-money" });
  const tt = moneyScreen.tick.tex;
  tt.wrapS = THREE.RepeatWrapping;
  tt.repeat.x = (48 * (6.0 / 0.28)) / 4096; // show the canvas at its true aspect, about a quarter at a time
  drawMoneyScreen();
}

const bigMoney = (c) => `${c > 0 ? "+" : c < 0 ? "\u2212" : ""}$${Math.round(Math.abs(c) / 100).toLocaleString("en-US")}`;
function drawMoneyScreen() {
  if (!moneyScreen) return;
  const m = moneyView.data?.money;
  const fl = moneyScreen.flash;
  const key = (m ? JSON.stringify([m.updated, m.monthTotal, m.allTotal, m.open.length, m.recent.length]) : `none:${moneyView.error}`) + (fl ? `|${fl.text}|${fl.sub}` : "");
  if (key === moneyScreen.key) return;
  moneyScreen.key = key;
  const tone = (n) => (n > 0 ? "#4ade80" : n < 0 ? "#f87171" : "#e2e8f0");
  // the board
  const { g, canvas: c, tex } = moneyScreen.head;
  g.fillStyle = "#03140f";
  g.fillRect(0, 0, c.width, c.height);
  g.textBaseline = "alphabetic";
  if (!m) {
    g.font = font(700, 44);
    g.fillStyle = "#94a3b8";
    g.fillText(moneyView.error ? "P&L board offline" : "Waiting for your P&L ledger", 40, 132);
  } else {
    const bets = m.systems.filter((x) => x.record);
    const wins = bets.reduce((n, x) => n + x.record.wins, 0);
    const losses = bets.reduce((n, x) => n + x.record.losses, 0);
    const cells = [[monthName(m.month), bigMoney(m.monthTotal.net), tone(m.monthTotal.net)],
      ["All time", bigMoney(m.allTotal.net), tone(m.allTotal.net)],
      ["Bets won\u2013lost", `${wins}\u2013${losses}`, "#e2e8f0"],
      ["Open bets", String(m.open.length), "#e2e8f0"]];
    cells.forEach(([label, value, color], i) => {
      const x = 40 + i * 248;
      g.font = font(600, 28);
      g.fillStyle = "#94a3b8";
      g.fillText(label, x, 72);
      g.font = font(800, 62);
      g.fillStyle = color;
      g.fillText(value, x, 158, 228);
    });
    g.font = font(600, 22);
    g.fillStyle = "#34d399";
    g.fillText("P&L LEDGER", 40, 206);
  }
  if (fl) { // a bet just settled: its result across the board for a few seconds
    g.fillStyle = "#03140f";
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = fl.color;
    g.fillRect(0, 0, c.width, 10);
    g.fillRect(0, c.height - 10, c.width, 10);
    g.textAlign = "center";
    g.font = font(900, 92);
    g.fillText(fl.text, c.width / 2, 130, c.width - 60);
    g.font = font(600, 30);
    g.fillStyle = "#cbd5e1";
    g.fillText(fl.sub, c.width / 2, 188, c.width - 60);
    g.textAlign = "left";
  }
  tex.needsUpdate = true;
  // the ticker: one strip of items, repeated (and squeezed a little) to fill the canvas exactly, so it loops
  const tk = moneyScreen.tick;
  const items = !m ? ["No P&L yet"] : [
    ...m.systems.map((x) => [`${x.name} ${money(x.month.net)} this month`, tone(x.month.net)]),
    ...m.open.map((b) => [`Open: ${b.market} ${(b.side || "").toUpperCase()} at ${b.price != null ? Math.round(b.price * 100) + "\u00a2" : "?"}`, "#fcd34d"]),
    ...m.recent.map((b) => [`${b.market} ${b.status === "void" ? "void" : `${b.status} ${money(b.pnl ?? 0)}`}`, tone(b.pnl ?? 0)]),
  ];
  const tg = tk.g;
  tg.setTransform(1, 0, 0, 1, 0, 0);
  tg.fillStyle = "#020b08";
  tg.fillRect(0, 0, tk.canvas.width, tk.canvas.height);
  tg.font = font(700, 26);
  tg.textBaseline = "middle";
  const gap = 70;
  const list = items.map((it) => (Array.isArray(it) ? it : [it, "#94a3b8"]));
  const unit = list.reduce((w, [text]) => w + tg.measureText(text).width + gap, 0) || 1;
  const reps = Math.max(1, Math.round(tk.canvas.width / unit));
  tg.setTransform(tk.canvas.width / (reps * unit), 0, 0, 1, 0, 0);
  let x = 0;
  for (let r = 0; r < reps; r++) {
    for (const [text, color] of list) {
      tg.fillStyle = color;
      tg.fillText(text, x, 25);
      x += tg.measureText(text).width;
      tg.fillStyle = "#1f5135";
      tg.fillText("\u25c6", x + gap / 2 - 8, 25);
      x += gap;
    }
  }
  tg.setTransform(1, 0, 0, 1, 0, 0);
  tk.tex.needsUpdate = true;
}

// ---------- project boards: a project's own numbers on a screen in its room ----------
// Projects send boards (POST /api/checkin?type=board: GoodPicks's hq_board.py, scripts/boards.py, inbox_bot.py);
// they come with each status refresh as app.boards. A board goes in the room it names (board.room), or the room
// named like its key; a room with two boards shows them in turn, BOARD_TURN_MS each. Clicking a board opens the
// desk it names (board.desk).
let boardScreens = {};
const BOARD_TONE = { good: "#4ade80", bad: "#f87171", warn: "#fbbf24", plain: "#e2e8f0" };
const BOARD_TURN_MS = 12_000;
const roomKey = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
function boardsIn(room) {
  return Object.entries(app.boards || {}).filter(([key, b]) => b && (b.room ? roomKey(b.room) : key) === room)
    .sort(([a], [b]) => a.localeCompare(b));
}
const boardRooms = () => [...new Set(Object.keys(app.boards || {}).map((k) => (app.boards[k]?.room ? roomKey(app.boards[k].room) : k)))].sort().join(",");
// the board a room's screen shows right now: [key, board, index, count], or null
function boardShown(room, now = Date.now()) {
  const list = boardsIn(room);
  if (!list.length) return null;
  const i = Math.floor(now / BOARD_TURN_MS) % list.length;
  return [list[i][0], list[i][1], i, list.length];
}
// the desk a click on a room's board opens: the one it names, else GoodPicks's model desk for its board
function boardDesk(room) {
  const shown = boardShown(room);
  const want = String(shown?.[1]?.desk || (shown?.[0] === "goodpicks" || room === "goodpicks" ? "goodpicks-model" : "")).toLowerCase();
  return want ? app.agents.find((a) => a.id === want || String(a.name).toLowerCase() === want)?.id || null : null;
}
function buildBoardScreen(parent, x, z, room) {
  block(parent, M.dark, x + 1.9, z + 0.43, 6.2, 0.1, 1.0, 1.75);
  const s = {
    head: canvasScreen(parent, x + 5, 1.98, z + 0.54, 6.0, 1.36, 1024, 232),
    tick: canvasScreen(parent, x + 5, 1.17, z + 0.54, 6.0, 0.28, 4096, 48),
    key: "",
  };
  boardScreens[room] = s;
  for (const part of [s.head, s.tick]) clickScreens.push({ mesh: part.plane, board: room, tab: "tab-team" });
  s.tick.tex.wrapS = THREE.RepeatWrapping;
  s.tick.tex.repeat.x = (48 * (6.0 / 0.28)) / 4096;
  drawBoardScreens();
}
setInterval(() => { if (Object.keys(boardScreens).length) drawBoardScreens(); }, 3000); // a room's boards take turns

function clipText(g, text, w) {
  let t = String(text || "");
  if (g.measureText(t).width <= w) return t;
  while (t.length > 4 && g.measureText(`${t}\u2026`).width > w) t = t.slice(0, -1);
  return `${t}\u2026`;
}
function drawBoardScreens() {
  for (const [room, s] of Object.entries(boardScreens)) {
    const shown = boardShown(room);
    const [key, b, idx, count] = shown || [room, null, 0, 0];
    const k = JSON.stringify([key, b || null]);
    if (k === s.key) continue;
    s.key = k;
    const { g, canvas: c, tex } = s.head;
    g.fillStyle = "#140f03";
    g.fillRect(0, 0, c.width, c.height);
    g.textBaseline = "alphabetic";
    if (!b) {
      g.font = font(700, 40);
      g.fillStyle = "#94a3b8";
      g.fillText(room === "goodpicks" ? "Waiting for GoodPicks's model board" : "Waiting for this room's board", 40, 132);
    } else {
      g.font = font(700, 22);
      g.fillStyle = "#fbbf24";
      g.fillText(String(b.title || key).toUpperCase() + (count > 1 ? `   ${idx + 1} of ${count}` : ""), 40, 40);
      g.textAlign = "right";
      g.fillStyle = "#94a3b8";
      g.fillText(`updated ${ago(b.updated)} ago`, c.width - 40, 40);
      g.textAlign = "left";
      g.font = font(700, 28);
      g.fillStyle = "#f8fafc";
      g.fillText(clipText(g, b.headline, c.width - 80), 40, 80);
      (b.tiles || []).forEach((t, i) => {
        const x = 40 + i * 248;
        g.font = font(600, 21);
        g.fillStyle = "#94a3b8";
        g.fillText(clipText(g, t.label, 228), x, 122);
        g.font = font(800, 40);
        g.fillStyle = BOARD_TONE[t.tone] || BOARD_TONE.plain;
        g.fillText(clipText(g, t.value, 228), x, 166);
      });
      if (b.progress) {
        const { done, of, label } = b.progress;
        g.font = font(600, 20);
        g.fillStyle = "#94a3b8";
        g.fillText(`${label || "Progress"}: ${done} of ${of}`, 40, 210);
        const x0 = 380, w = c.width - 40 - x0, seg = w / of;
        for (let i = 0; i < of; i++) {
          g.fillStyle = i < done ? "#4ade80" : "#3f3a26";
          g.fillRect(x0 + i * seg + 3, 194, seg - 6, 18);
        }
      }
    }
    tex.needsUpdate = true;
    const tk = s.tick;
    const tg = tk.g;
    const items = (b?.lines?.length ? b.lines : [{ t: b ? "Nothing new tonight" : "No board yet", tone: "plain" }])
      .map((l) => [l.t, l.tone === "plain" ? "#cbd5e1" : BOARD_TONE[l.tone]]);
    tg.setTransform(1, 0, 0, 1, 0, 0);
    tg.fillStyle = "#0b0802";
    tg.fillRect(0, 0, tk.canvas.width, tk.canvas.height);
    tg.font = font(700, 26);
    tg.textBaseline = "middle";
    const gap = 70;
    const unit = items.reduce((w, [text]) => w + tg.measureText(text).width + gap, 0) || 1;
    const reps = Math.max(1, Math.round(tk.canvas.width / unit));
    tg.setTransform(tk.canvas.width / (reps * unit), 0, 0, 1, 0, 0);
    let x = 0;
    for (let r = 0; r < reps; r++) {
      for (const [text, color] of items) {
        tg.fillStyle = color;
        tg.fillText(text, x, 25);
        x += tg.measureText(text).width;
        tg.fillStyle = "#5c4a13";
        tg.fillText("\u25c6", x + gap / 2 - 8, 25);
        x += gap;
      }
    }
    tg.setTransform(1, 0, 0, 1, 0, 0);
    tk.tex.needsUpdate = true;
  }
}

// ---------- bet celebrations ----------
// When a bet in your P&L ledger settles, the Money board shows the result for 8 seconds; a win also bursts
// confetti over the room. Bets already settled when the page first sees them are remembered, not celebrated.

const betKey = (b) => [b.system, b.market, b.side, b.date].join("|");
function checkSettled() {
  const m = moneyView.data?.money;
  if (!m || app.demo) return;
  let raw = null;
  try { raw = JSON.parse(store.get("hq-bets-seen", "")); } catch { /* first visit */ }
  const first = !Array.isArray(raw);
  const seen = new Set(first ? [] : raw);
  const fresh = m.recent.filter((b) => b.status !== "void" && !seen.has(betKey(b)));
  if (!first && !fresh.length) return;
  for (const b of m.recent) seen.add(betKey(b));
  store.set("hq-bets-seen", JSON.stringify([...seen].slice(-300)));
  if (!first) celebrate(fresh.filter((b) => b.status === "won"), fresh.filter((b) => b.status !== "won"));
}

let flashTimer = null;
function celebrate(won, lost) {
  if (!moneyScreen) return;
  const all = [...won, ...lost];
  const net = all.reduce((n, b) => n + (b.pnl ?? 0), 0);
  const one = all.length === 1 ? all[0] : null;
  moneyScreen.flash = {
    text: `${net >= 0 ? "WON" : "LOST"} ${bigMoney(net)}`,
    sub: one ? [one.market, one.system].filter(Boolean).join(" \u00b7 ") : `${won.length} won, ${lost.length} lost`,
    color: net >= 0 ? "#4ade80" : "#f87171",
  };
  drawMoneyScreen();
  if (net > 0) launchConfetti();
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    if (!moneyScreen) return;
    moneyScreen.flash = null;
    moneyScreen.head.mat.color.setScalar(0.82);
    drawMoneyScreen();
  }, 8000);
}

// confetti: one instanced mesh of paper bits that burst from the board toward you, flutter down and fade
const CONFETTI_N = 140;
const CONFETTI_COLORS = ["#4ade80", "#facc15", "#38bdf8", "#f472b6", "#a78bfa", "#fb923c"].map((c) => new THREE.Color(c));
let confetti = null;
function launchConfetti() {
  if (!moneyScreen || reduceMotion) return;
  if (!confetti) {
    const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.12, 0.18), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), CONFETTI_N);
    mesh.frustumCulled = false;
    for (let i = 0; i < CONFETTI_N; i++) mesh.setColorAt(i, CONFETTI_COLORS[i % CONFETTI_COLORS.length]);
    office.add(mesh);
    confetti = { mesh, parts: [], age: 0 };
  }
  const { x, z } = moneyScreen.room;
  confetti.parts = Array.from({ length: CONFETTI_N }, () => ({
    p: new THREE.Vector3(x + 5 + (Math.random() - 0.5) * 4, 2.4 + Math.random() * 0.6, z + 0.8 + Math.random() * 0.5),
    v: new THREE.Vector3((Math.random() - 0.5) * 5, 2 + Math.random() * 3, 0.5 + Math.random() * 3.5),
    r: new THREE.Euler(Math.random() * 6, Math.random() * 6, Math.random() * 6),
    w: new THREE.Vector3((Math.random() - 0.5) * 12, (Math.random() - 0.5) * 12, (Math.random() - 0.5) * 12),
  }));
  confetti.age = 0;
  confetti.mesh.visible = true;
}
const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _sc = new THREE.Vector3();
function updateConfetti(dt) {
  if (!confetti?.mesh.visible) return;
  const age = (confetti.age += dt); // counted in frames' time, so a slow tab plays it whole
  if (age > 6) { confetti.mesh.visible = false; return; }
  _sc.setScalar(age > 5 ? 6 - age : 1); // shrinks away in the last second
  confetti.parts.forEach((c, i) => {
    if (c.p.y > 0.03) {
      c.v.y -= 6 * dt; // gravity
      c.v.multiplyScalar(1 - 1.6 * dt); // air
      c.v.y = Math.max(c.v.y, -1.4); // flutters, doesn't drop
      c.p.addScaledVector(c.v, dt);
      c.r.x += c.w.x * dt; c.r.y += c.w.y * dt; c.r.z += c.w.z * dt;
    } else {
      c.p.y = 0.03;
      c.r.set(-Math.PI / 2, 0, c.r.z); // lies flat on the floor
    }
    confetti.mesh.setMatrixAt(i, _m4.compose(c.p, _q.setFromEuler(c.r), _sc));
  });
  confetti.mesh.instanceMatrix.needsUpdate = true;
}

// the simulation settles a pretend Kalshi bet now and then (most of them wins)
let betTimer = null;
function demoBet() {
  if (!app.demo) return;
  const won = Math.random() < 0.75;
  const b = { market: `KXHIGH${pickOne(["NY", "CHI", "MIA", "AUS", "DEN"])}`, system: "kalshi", status: won ? "won" : "lost",
    pnl: won ? 4000 + Math.round(Math.random() * 16000) : -(30000 + Math.round(Math.random() * 70000)) };
  celebrate(won ? [b] : [], won ? [] : [b]);
}

// an empty desk's monitor shows a dim screensaver in the room's color
function ambientDesk(dsk, color) {
  dsk.screenMat.emissive.set(color);
  dsk.screenMat.emissiveIntensity = 0.15;
  ambientScreens.push({ mat: dsk.screenMat, phase: Math.random() * 6 });
}

// an empty department slot: room to grow
function buildOpenDesks(parent, x, z, d) {
  zone(parent, x, z, DW, d, "#64748b", "Open desks", true);
  for (let i = 0; i < deskRows(d) * 3; i++) {
    const at = deskSpot(x, z, i);
    ambientDesk(desk(parent, at.x, at.z, "#475569"), "#64748b");
  }
  plant(parent, x + DW - 0.95, z + d - 0.95, 0.8);
}

// A glass partition along x (alongX) or along z, at the fixed coordinate `at`, from a to b: a pane, a rail on top
// and a post every few steps. `doors` are openings, each [middle, width] (floorplan.js says where they go).
const GLASS_H = 1.15;
function glassRun(parent, alongX, at, a, b, doors = [], hgt = GLASS_H) {
  // a box `len` long starting at s along the run, `t` thick across it
  const put = (mat, s, len, y0, h, t, shadow) => (alongX ? block(parent, mat, s, at - t / 2, len, t, y0, h, shadow) : block(parent, mat, at - t / 2, s, t, len, y0, h, shadow));
  for (const [s, e] of paneSpans(a, b, doors)) {
    put(M.glass, s, e - s, 0.06, hgt - 0.06, 0.04, false);
    put(M.frame, s, e - s, hgt, 0.06, 0.09, true);
    for (const p of stops(s, e - 0.07, 2.3)) put(M.frame, p, 0.07, 0, hgt, 0.09, true);
  }
}

const WALL_H = 1.9;

function buildShell(parent, W, D, doorX) {
  block(parent, M.floor, -0.3, -0.3, W + 0.6, D + 0.6, -0.25, 0.25, false);
  // floor grid
  const pts = [];
  for (let x = 0; x <= W; x += 1.5) pts.push(x, 0.005, 0, x, 0.005, D);
  for (let z = 0; z <= D; z += 1.5) pts.push(0, 0.005, z, W, 0.005, z);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  parent.add(new THREE.LineSegments(geo, M.grid));
  // back wall: solid, with the city in its windows (buildSkyline) and lit panes on the outside
  block(parent, M.wall, -0.3, -0.3, W + 0.6, 0.3, 0, WALL_H);
  block(parent, M.frame, 0, 0, W, 0.07, 0.3, 0.07, false); // window sill
  for (const x of stops(0, W - 0.08, 2.6)) block(parent, M.frame, x, 0, 0.08, 0.05, 0.37, 1.31, false); // mullions
  for (const x of stops(0.5, W - 2.3, 2.6)) block(parent, M.pane, x, -0.33, 1.8, 0.04, 0.55, 1.05, false);
  // side walls: a solid base, a beam on top, glass between them and a post every few steps
  for (const wx of [-0.3, W]) {
    block(parent, M.wall, wx, -0.3, 0.3, D + 0.6, 0, 0.55);
    block(parent, M.wall, wx, -0.3, 0.3, D + 0.6, 1.66, WALL_H - 1.66);
    block(parent, M.glass, wx + 0.12, 0, 0.06, D, 0.55, 1.11, false);
    for (const z of [...stops(0, D, 2.6), D + 0.22]) block(parent, M.wall, wx, z - 0.08, 0.3, 0.16, 0.55, 1.11);
  }
  // front: a low glass wall you can see over, open at the door
  const doorL = doorX - DOOR_W / 2, doorR = doorX + DOOR_W / 2;
  for (const [a, b] of [[-0.3, doorL], [doorR, W + 0.3]]) {
    block(parent, M.wall, a, D, b - a, 0.3, 0, 0.35);
    block(parent, M.glass, a, D + 0.12, b - a, 0.06, 0.35, 0.65, false);
    block(parent, M.frame, a, D + 0.09, b - a, 0.12, 1.0, 0.06);
    for (const x of stops(a, b - 0.08, 2.6)) block(parent, M.frame, x, D + 0.09, 0.08, 0.12, 0.35, 0.65);
  }
  // the front door: a frame with a strip of light across the top, and a mat inside
  for (const px of [doorL - 0.2, doorR]) block(parent, M.wall, px, D, 0.2, 0.3, 0, 2.3);
  block(parent, M.wall, doorL - 0.2, D, DOOR_W + 0.4, 0.3, 2.3, 0.24);
  block(parent, M.neon, doorL, D + 0.3, DOOR_W, 0.04, 2.37, 0.08, false);
  block(parent, M.neon, doorL, D - 0.04, DOOR_W, 0.04, 2.37, 0.08, false);
  block(parent, M.rug, doorX - 1.1, D - 1.45, 2.2, 1.2, 0, 0.03, false);
  // neon strips along the top of the walls and the floor line
  block(parent, M.neon, 0, 0, W, 0.06, 1.75, 0.07, false);
  block(parent, M.neon, 0, 0, W, 0.06, 0.25, 0.05, false);
  block(parent, M.neon, 0, 0, 0.06, D, 1.75, 0.07, false);
  block(parent, M.neon, W - 0.06, 0, 0.06, D, 1.75, 0.07, false);
  for (const px of [0, W - 0.08]) block(parent, M.neon, px, D - 0.08, 0.08, 0.08, 0, 1.9, false);
  // planters along the tops of the back and side walls
  let n = 0;
  const planter = (x, z, alongX) => {
    parent.add(mesh(G.box, M.pot, x, 1.98, z, alongX ? 0.5 : 0.26, 0.16, alongX ? 0.26 : 0.5, false));
    parent.add(mesh(G.ball, n++ % 2 ? M.leaf : M.leaf2, x, 2.12, z, alongX ? 0.55 : 0.3, 0.32, alongX ? 0.3 : 0.55, false));
  };
  for (let x = 1.2; x < W - 0.6; x += 2.2) planter(x, -0.15, true);
  for (let z = 1.5; z < D - 0.6; z += 2.2) { planter(-0.15, z, false); planter(W + 0.15, z, false); }
  buildSkyline(parent, W);
}

// a night city seen through the back windows
let skylineMat = null;
function buildSkyline(parent, W) {
  const c = document.createElement("canvas");
  c.width = 2048; c.height = 192;
  const g = c.getContext("2d");
  const sky = g.createLinearGradient(0, 0, 0, 192);
  sky.addColorStop(0, "#071226");
  sky.addColorStop(1, "#0d2248");
  g.fillStyle = sky;
  g.fillRect(0, 0, 2048, 192);
  let x = 0;
  while (x < 2048) {
    const bw = 30 + Math.random() * 70;
    const bh = 50 + Math.random() * 125;
    g.fillStyle = Math.random() < 0.5 ? "#0a1530" : "#101d3d";
    g.fillRect(x, 192 - bh, bw - 4, bh);
    for (let wy = 192 - bh + 8; wy < 186; wy += 9) {
      for (let wx = x + 5; wx < x + bw - 10; wx += 8) {
        if (Math.random() < 0.32) {
          g.fillStyle = Math.random() < 0.8 ? "#fcd34d" : "#93c5fd";
          g.fillRect(wx, wy, 3, 4);
        }
      }
    }
    x += bw;
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.repeat.x = Math.max(1, W / 26);
  skylineMat = new THREE.MeshBasicMaterial({ map: tex });
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(W, 1.3), skylineMat);
  plane.position.set(W / 2, 1.02, 0.02);
  parent.add(plane);
}

// Glass between the rooms, where floorplan.js puts it (clear of the robots' ways, a door wherever one crosses),
// and a solid wall for the restrooms, with a door from the kitchen.
function buildPartitions(parent, plan) {
  for (const w of glassWalls(plan)) glassRun(parent, w.alongX, w.at, w.a, w.b, w.doors);
  const { D, ex, sD, mD } = plan;
  const rz = sD + mD;
  block(parent, M.white, ex + EW / 2 - 0.05, rz, 0.1, 2.5, 0, 1.4);
  if (D - ROOM_PAD - rz - 3.6 > 0.2) block(parent, M.white, ex + EW / 2 - 0.05, rz + 3.6, 0.1, D - ROOM_PAD - rz - 3.6, 0, 1.4);
}

// The grounds: a lawn that fades into the background, a path from the front door with lamps along it, hedges
// under the front windows, and trees around the building (floorplan.js says where).
function buildGrounds(parent, W, D, doorX) {
  const R = Math.max(W, D) * 1.7;
  const lawn = new THREE.Mesh(new THREE.CircleGeometry(R, 48), M.lawn);
  lawn.rotation.x = -Math.PI / 2;
  lawn.position.set(W / 2, -0.03, D / 2);
  lawn.receiveShadow = true;
  lawn.renderOrder = -1; // drawn before the glass, which is see-through too
  parent.add(lawn);
  // path, a landing at the door and a round end
  const len = 10;
  block(parent, M.path, doorX - 1.4, D + 0.3, 2.8, len, -0.03, 0.04, false);
  block(parent, M.path, doorX - 2.6, D + 0.3, 5.2, 1.5, -0.03, 0.041, false);
  parent.add(mesh(G.cyl, M.path, doorX, -0.01, D + 0.3 + len, 5.6, 0.042, 5.6, false));
  for (let z = D + 2.6; z < D + len; z += 2.6) {
    for (const sx of [-1, 1]) {
      parent.add(mesh(G.post, M.frame, doorX + sx * 1.75, 0.3, z, 0.09, 0.6, 0.09));
      parent.add(mesh(G.lamp, M.lamp, doorX + sx * 1.75, 0.66, z, 1.7, 1.7, 1.7, false));
    }
  }
  // hedges under the front windows, either side of the door
  for (const [a, b] of [[0.6, doorX - DOOR_W / 2 - 1.5], [doorX + DOOR_W / 2 + 1.5, W - 0.6]]) {
    if (b - a > 1) block(parent, M.tree, a, D + 0.55, b - a, 0.7, -0.03, 0.62);
  }
  // trees: a trunk, a crown and a smaller crown on top, leaning a little
  for (const { x, z, s, alt, dx, dz } of treeSpots(W, D, doorX)) {
    const mat = alt ? M.tree : M.tree2;
    parent.add(mesh(G.trunk, M.trunk, x, 0.8 * s, z, 0.5 * s, 1.7 * s, 0.5 * s));
    parent.add(mesh(G.crown, mat, x, 2.5 * s, z, 2.7 * s, 2.6 * s, 2.7 * s));
    parent.add(mesh(G.crown, mat, x + dx, 3.5 * s, z + dz, 1.9 * s, 1.8 * s, 1.9 * s));
  }
}

function rebuildOffice() {
  office.traverse((o) => {
    if (o.isCSS2DObject) o.element.remove();
    if (o.isMesh || o.isLineSegments) {
      if (!SHARED_GEO.has(o.geometry)) o.geometry.dispose();
      if (!SHARED_MAT.has(o.material)) o.material.dispose();
    }
  });
  scene.remove(office);
  office = new THREE.Group();
  bots.clear();
  roomFloors = [];
  roomNeons = [];
  roomTags = [];
  breakSeats = [];
  puffs = [];
  chairMats.clear(); // disposed with the office above
  tvScreen = null;
  chiefScreen = null;
  moneyScreen = null;
  boardScreens = {};
  confetti = null;
  clickScreens = [];
  ambientScreens = [];
  sign = null;

  // Chief and the bot that answers for it get Chief's office when the building has room for one (planOffice
  // decides); then their department is laid out without them, and is left out when nobody else is in it
  const staff = app.agents.filter((a) => !isSub(a));
  const crew = chiefCrew(staff);
  const others = staff.filter((a) => !crew.includes(a));
  const sizes = (list) => groupsOf(list).map(([, members]) => members.length);
  const plan = planOffice(sizes(staff), crew.length ? { seats: crew.length, sizes: sizes(others) } : null);
  const groups = groupsOf(plan.chief ? others : staff);
  const { cols, rows, rowDepths, deptDepth, D, W, breakD, ex, sD, mD, doorX } = plan;
  hallZ = plan.hallZ; // the walkway between the departments and the south rooms

  buildShell(office, W, D, doorX);
  buildGrounds(office, W, D, doorX);

  buildBreakRoom(office, breakD);
  buildStudio(office, breakD, D - breakD);

  // departments
  const seats = [];
  let z = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const entry = groups[r * cols + c];
      if (entry) {
        const color = ROOM_COLORS[(r * cols + c) % ROOM_COLORS.length];
        seats.push(...buildDepartment(office, WW + c * DW, z, rowDepths[r], entry[0], color, entry[1], r === rows - 1));
      } else {
        buildOpenDesks(office, WW + c * DW, z, rowDepths[r]);
      }
    }
    z += rowDepths[r];
  }

  // south strip
  buildOwnerOffice(office, WW, deptDepth, D - deptDepth);
  if (plan.chief) seats.push(...buildChiefOffice(office, plan, crew, D - deptDepth));
  buildReception(office, plan.receptionX, deptDepth, ex - plan.receptionX, D - deptDepth);

  // east wing
  buildServerRoom(office, ex, 0, sD);
  buildMeetingRoom(office, ex, sD, mD);
  buildKitchen(office, ex, sD + mD, EW / 2, D - sD - mD);
  buildRestrooms(office, ex + EW / 2, sD + mD, EW / 2, D - sD - mD);
  buildPartitions(office, plan);

  mergeStatic(office);

  // robots
  for (const s of seats) bots.set(s.agent.id, makeBot(s.agent, s));

  office.position.set(-W / 2, 0, -D / 2);
  extent = new THREE.Box3(new THREE.Vector3(-W / 2, 0, -D / 2), new THREE.Vector3(W / 2, 2, D / 2));
  scene.add(office);

  const span = Math.max(W, D) * 0.6 + 4;
  sun.position.set(-span * 0.3, span * 1.3, span * 0.7);
  Object.assign(sun.shadow.camera, { left: -span, right: span, top: span, bottom: -span, near: 1, far: span * 4 });
  sun.shadow.camera.updateProjectionMatrix();

  firstPlacement = true;
  applyTheme();
  fitCamera(true);
}

// Fewer objects draw much faster, on phones most of all: furniture that never moves becomes one mesh per
// material (all the desks, all the LEDs of one color...). One-off materials (screens, signs) stay as they are.
function mergeStatic(group) {
  const sets = new Map();
  for (const o of group.children) {
    if (!o.isMesh) continue;
    const key = `${o.material.uuid}:${o.castShadow}`;
    if (!sets.has(key)) sets.set(key, []);
    sets.get(key).push(o);
  }
  for (const list of sets.values()) {
    if (list.length < 2) continue;
    const geos = list.map((o) => {
      o.updateMatrix();
      const g = (o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone()).applyMatrix4(o.matrix);
      for (const name of Object.keys(g.attributes)) if (!["position", "normal", "uv"].includes(name)) g.deleteAttribute(name);
      return g;
    });
    const merged = mergeGeometries(geos, false);
    for (const g of geos) g.dispose();
    if (!merged) continue; // shapes that can't be combined stay separate
    const m = new THREE.Mesh(merged, list[0].material);
    m.castShadow = list[0].castShadow;
    m.receiveShadow = true;
    for (const o of list) {
      group.remove(o);
      if (!SHARED_GEO.has(o.geometry)) o.geometry.dispose();
    }
    group.add(m);
  }
}

// ======================================================================
// Robots
// ======================================================================

function makeBot(agent, seat, scale = BOT_SCALE) {
  const g = new THREE.Group();
  const accent = new THREE.MeshStandardMaterial({ color: systemColor(agent.system), roughness: 0.5, emissive: systemColor(agent.system), emissiveIntensity: 0.15 });
  const eyeMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 1 });
  const lampMat = new THREE.MeshStandardMaterial({ color: 0x777777, emissive: 0x000000 });
  g.add(mesh(G.torso, M.robot, 0, 0.25, 0));
  // head, face, antenna and lamp turn together (idle robots look around)
  const head = new THREE.Group();
  head.position.y = 0.7;
  head.add(mesh(G.head, M.robot, 0, 0, 0));
  const face = mesh(G.face, M.face, 0, 0, -0.192, 1, 1, 1, false);
  face.rotation.y = Math.PI; // the robot's front is -z
  head.add(face);
  for (const ex of [-0.08, 0.08]) head.add(mesh(G.eye, eyeMat, ex, 0.01, -0.2, 1, 1, 1, false));
  head.add(mesh(G.cyl, M.dark, 0, 0.24, 0, 0.025, 0.2, 0.025, false));
  head.add(mesh(G.lamp, lampMat, 0, 0.36, 0, 1, 1, 1, false));
  g.add(head);
  const emblem = mesh(G.emblem, accent, 0, 0.3, -0.172, 1, 1, 1, false);
  emblem.rotation.x = Math.PI / 2;
  g.add(emblem);
  // arms swing from the shoulder: rotation.x > 0 swings forward, rotation.z tilts outward
  const arms = [-1, 1].map((sx) => {
    const pivot = new THREE.Group();
    pivot.position.set(sx * 0.29, 0.4, 0);
    pivot.rotation.z = sx * 0.18;
    pivot.add(mesh(G.arm, accent, 0, -0.15, 0));
    g.add(pivot);
    return pivot;
  });
  const legs = [-1, 1].map((sx) => {
    const l = mesh(G.leg, accent, sx * 0.11, -0.16, 0);
    g.add(l);
    return l;
  });
  // a floating "!" beside the head while the robot is waiting on you
  const alert = new THREE.Group();
  alert.add(mesh(G.box, M.alert, 0, 0.1, 0, 0.06, 0.17, 0.06, false));
  alert.add(mesh(G.box, M.alert, 0, -0.04, 0, 0.06, 0.06, 0.06, false));
  alert.position.set(-0.42, 1.0, 0);
  alert.visible = false;
  g.add(alert);

  const name = h("span", { class: "name" }, nameOf(agent));
  const msg = h("span", { class: "msg" });
  const dot = h("span", { class: "dot" });
  // how long ago it finished, shown while it is "Answered" (tickTimes keeps it counting)
  const done = live(agent.updatedAt, { before: "\u2713 ", after: " ago", attrs: { class: "done" } });
  const el = h("div", { class: isSub(agent) ? "bot-tag sub" : "bot-tag" }, dot, name, done, badge(agent.system), msg);
  const tag = tagObject(el, 0, TAG_Y, 0, 0.5, 1);
  g.add(tag);

  g.scale.setScalar(scale);
  g.traverse((o) => { o.userData.agentId = agent.id; });
  office.add(g);
  return {
    id: agent.id, g, head, alert, eyeMat, lampMat, arms, legs, el, tag, name, msg, dot, done, desk: seat, state: null,
    path: [], target: null, sitting: true, phase: Math.random() * 6,
    moment: null, fidget: null, nextFidget: 2 + Math.random() * 8, nextPuff: 0,
    scale, standY: 0.31 * scale, grow: 1,
  };
}

const BOT_SCALE = 1.25;
const STAND_Y = 0.31 * BOT_SCALE; // robot origin height when standing (feet on the floor)

function setPose(bot, sitting) {
  bot.sitting = sitting;
  for (const l of bot.legs) {
    l.rotation.x = sitting ? -Math.PI / 2 : 0; // legs forward when seated
    l.position.y = sitting ? -0.02 : -0.16;
    l.position.z = sitting ? -0.16 : 0;
  }
}

// Name tags float above the head (spreadTags keeps resting robots' tags from covering each other).
const TAG_Y = 1.32;

// A few idle robots at a time take a break (a fresh pick every BREAK_MS); the rest stay at their desks.
function breakTakers() {
  const bucket = Math.floor(Date.now() / BREAK_MS);
  const score = (id) => {
    let x = 2166136261;
    for (const ch of `${id}:${bucket}`) x = Math.imul(x ^ ch.charCodeAt(0), 16777619);
    return x >>> 0;
  };
  return new Set(app.agents.filter((a) => !isSub(a) && stateOf(a) === "idle" && bots.has(a.id))
    .map((a) => [score(a.id), a.id]).sort((p, q) => p[0] - q[0]).slice(0, BREAK_MAX).map(([, id]) => id));
}

// Each spot says how to reach it without walking through furniture or walls: along its lane (the gap behind a
// row of chairs, or in front of a couch) to its aisle, and up the aisle to the hallway. floorplan.js has the
// rules (deskWay, couchWay): a front-row desk's aisle is the gap to its left; behind the front row it is the
// walkway on the room's left; the break room's is the walkway on its right.
// A robot leaves a desk chair sideways first (exitX), so it doesn't walk through the chair back.
function seatFor(bot, away, restIndex) {
  if (away) {
    const s = breakSeats[restIndex];
    if (s) return { pos: s.pos, face: s.face, sit: true, ...couchWay(s.pos) };
    // more resting robots than seats: stand in rows near the TV
    const at = standSpot(restIndex - breakSeats.length);
    const pos = new THREE.Vector3(at.x, STAND_Y, at.z);
    return { pos, face: Math.PI, sit: false, ...standWay(pos) };
  }
  const pos = bot.desk.seat;
  return { pos, face: bot.desk.face, sit: true, ...bot.desk.way };
}

// the way in to a spot from the hallway, ending on the spot
function approach(spot) {
  const corners = wayIn(spot.pos, spot, hallZ);
  return [...corners.slice(0, -1).map(([x, z]) => new THREE.Vector3(x, 0, z)), spot.pos.clone()];
}

function placeBots() {
  let rest = 0;
  const breakers = breakTakers();
  for (const a of app.agents) {
    if (isSub(a)) continue;
    const bot = bots.get(a.id);
    if (!bot) continue;
    const st = stateOf(a);
    const away = st === "no_update" || breakers.has(a.id);
    const spot = seatFor(bot, away, away ? rest++ : 0);
    const same = bot.target && bot.target.pos.equals(spot.pos);
    if (!same) {
      const from = bot.path.length ? null : bot.target; // where it sits now (null: it's already walking)
      bot.target = spot;
      if (firstPlacement || reduceMotion) {
        bot.g.position.copy(spot.pos);
        bot.g.rotation.y = spot.face;
        bot.path = [];
        setPose(bot, spot.sit);
      } else {
        // stand up, out the way it came in (lane, aisle, hallway), along the hallway, and in to the new spot
        const p = bot.g.position;
        setPose(bot, false);
        p.y = bot.standY;
        bot.path = [
          ...(from?.aisleX != null ? approach(from).reverse().slice(1) : [new THREE.Vector3(p.x, 0, hallZ)]),
          ...approach(spot),
        ];
      }
    }
    setBotState(bot, a, st);
  }
  syncSubBots();
  firstPlacement = false;
}

// ---------- subagents: small robots that stand next to the session that started them ----------

const SUB_SCALE = BOT_SCALE * 0.68;
// spots around a parent's chair (x, z offsets), in the gaps between desks
const SUB_SPOTS = [[1.45, 0.1], [-1.45, 0.1], [1.45, 1.0], [-1.45, 1.0], [0.75, 1.55], [-0.75, 1.55], [0, 2.0]];

function subSpot(parent, i) {
  const base = parent.target?.pos ?? parent.g.position;
  const [dx, dz] = SUB_SPOTS[i] ?? [((i - SUB_SPOTS.length) % 4) * 0.8 - 1.2, 2.4 + Math.floor((i - SUB_SPOTS.length) / 4) * 0.7];
  const pos = new THREE.Vector3(base.x + dx, 0.31 * SUB_SCALE, base.z + dz);
  const face = Math.atan2(-(base.x - pos.x), -(base.z - pos.z)); // look at the parent
  return { pos, face, sit: false };
}

function makeBeam(color) {
  const mat = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 2.4, transparent: true, opacity: 0.9, depthWrite: false });
  const tube = new THREE.Mesh(new THREE.BufferGeometry(), mat);
  const pmat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: color, emissiveIntensity: 3 });
  const packet = new THREE.Mesh(PACKET_GEO, pmat);
  office.add(tube, packet);
  return { tube, packet, mat, pmat, key: "", curve: null };
}

function disposeBot(bot) {
  bot.g.traverse((o) => {
    if (o.isCSS2DObject) o.element.remove();
    if (o.isMesh && !SHARED_MAT.has(o.material)) o.material.dispose();
  });
  office.remove(bot.g);
  if (bot.beam) {
    bot.beam.tube.geometry.dispose();
    bot.beam.mat.dispose();
    bot.beam.pmat.dispose();
    office.remove(bot.beam.tube, bot.beam.packet);
  }
}

function syncSubBots() {
  const live = new Set();
  const count = new Map(); // parent id -> subagents placed so far
  for (const a of app.agents) {
    if (!isSub(a)) continue;
    const parent = bots.get(a.detail.parent);
    if (!parent || isSub(parent.agent)) continue; // parent isn't on the board: listed in the panel only
    live.add(a.id);
    const i = count.get(a.detail.parent) ?? 0;
    count.set(a.detail.parent, i + 1);
    const spot = subSpot(parent, i);
    let bot = bots.get(a.id);
    if (!bot) {
      bot = makeBot(a, {}, SUB_SCALE);
      bot.parentId = a.detail.parent;
      bot.beam = makeBeam(HANDOFF_HEX);
      setPose(bot, false);
      bot.target = spot;
      if (firstPlacement || reduceMotion) {
        bot.g.position.copy(spot.pos);
        bot.g.rotation.y = spot.face;
      } else {
        // pops out of the parent's desk, then walks to its spot
        const from = parent.target?.pos ?? parent.g.position;
        bot.g.position.set(from.x, bot.standY, from.z + 0.3);
        bot.grow = 0;
        bot.g.scale.setScalar(0.01);
        bot.path = [spot.pos.clone()];
      }
      bots.set(a.id, bot);
    } else if (!bot.target.pos.equals(spot.pos)) {
      bot.target = spot;
      if (reduceMotion) { bot.g.position.copy(spot.pos); bot.g.rotation.y = spot.face; }
      else bot.path = [spot.pos.clone()];
    }
    bot.agent = a;
    setBotState(bot, a, stateOf(a));
  }
  for (const [id, bot] of bots) {
    if (bot.beam && !live.has(id)) {
      disposeBot(bot);
      bots.delete(id);
    }
  }
}

// chest of a robot, in office coordinates
const chest = (bot, out) => out.copy(bot.g.position).setY(bot.g.position.y + 0.3 * bot.scale * (bot.grow ?? 1));

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
function updateBeam(bot, t) {
  const parent = bots.get(bot.parentId);
  const beam = bot.beam;
  if (!parent) { beam.tube.visible = beam.packet.visible = false; return; }
  chest(parent, _a);
  chest(bot, _b);
  const key = `${_a.x.toFixed(2)},${_a.y.toFixed(2)},${_a.z.toFixed(2)},${_b.x.toFixed(2)},${_b.y.toFixed(2)},${_b.z.toFixed(2)}`;
  if (key !== beam.key) {
    beam.key = key;
    const mid = _a.clone().lerp(_b, 0.5);
    mid.y = Math.max(_a.y, _b.y) + 0.35 + _a.distanceTo(_b) * 0.18;
    beam.curve = new THREE.QuadraticBezierCurve3(_a.clone(), mid, _b.clone());
    beam.tube.geometry.dispose();
    beam.tube.geometry = new THREE.TubeGeometry(beam.curve, 24, 0.028, 6, false);
  }
  const working = bot.state === "working";
  const done = bot.state === "answered" || RESTING.has(bot.state);
  beam.tube.visible = true;
  beam.mat.opacity = done ? 0.35 : 0.9;
  beam.mat.emissiveIntensity = done ? 0.6 : reduceMotion ? 2.4 : 2.0 + Math.sin(t * 3 + bot.phase) * 0.6;
  // a packet of work travels from the session to its subagent while it works
  beam.packet.visible = working && !reduceMotion;
  if (beam.packet.visible) beam.packet.position.copy(beam.curve.getPoint((t * 0.55 + bot.phase) % 1));
}

function setBotState(bot, agent, st) {
  // resting tags are small: "Claude Code: agent-hq" shows as "agent-hq" (hover for the full name)
  bot.name.textContent = RESTING.has(st) ? nameOf(agent).replace(/^[^:]{2,20}:\s*/, "") : nameOf(agent);
  bot.el.title = agent.name;
  bot.msg.textContent = `${STATES[st].label}${agent.message ? `: ${agent.message}` : ""}`;
  bot.el.style.setProperty("--c", STATES[st].hex);
  bot.dot.style.setProperty("--c", STATES[st].hex);
  bot.el.classList.toggle("on", agent.id === app.selected);
  bot.el.classList.toggle("rest", RESTING.has(st)); // resting robots get a smaller label
  bot.el.classList.toggle("finished", st === "answered");
  if (bot.done.dataset.ts !== String(agent.updatedAt)) {
    bot.done.dataset.ts = agent.updatedAt;
    bot.done.textContent = `\u2713 ${ago(agent.updatedAt)} ago`;
  }
  if (bot.state === st) return;
  const prev = bot.state;
  bot.state = st;
  bot.alert.visible = st === "needs_approval";
  if (prev && !reduceMotion) { // a change while you watch, not the first placement
    const now = clockT.elapsedTime;
    if (st === "answered") bot.moment = { kind: "hop", t0: now, dur: 1.1 };
    if (st === "error") {
      bot.moment = { kind: "shake", t0: now, dur: 0.7 };
      puff(bot, 6);
      bot.nextPuff = now + 4 + Math.random() * 2;
    }
  }
  const color = new THREE.Color(STATES[st].hex);
  const resting = RESTING.has(st);
  bot.lampMat.color.copy(color);
  bot.lampMat.emissive.copy(st === "no_update" ? new THREE.Color(0) : color);
  bot.eyeMat.color.copy(resting ? new THREE.Color(0xdbeafe) : color);
  bot.eyeMat.emissive.copy(resting ? new THREE.Color(0x9fd8ff) : color);
  const scr = bot.desk.screenMat;
  if (scr) {
    const code = st === "working" ? CODE_TEXES[Math.floor(bot.phase) % CODE_TEXES.length] : null;
    if (scr.emissiveMap !== code) { scr.emissiveMap = code; scr.needsUpdate = true; }
    scr.emissive.copy(code ? new THREE.Color(0xffffff) : resting ? new THREE.Color(0x0b1b33) : color);
  }
}

// a few gray puffs that rise from the robot's shoulders and drift outward (below its name tag), then fade
function puff(bot, n) {
  const p = bot.g.position;
  for (let i = 0; i < n; i++) {
    const side = i % 2 ? 1 : -1;
    const mat = new THREE.MeshStandardMaterial({ color: 0x9ca3af, emissive: 0x1f2937, roughness: 1, transparent: true, opacity: 0, depthWrite: false });
    const m = new THREE.Mesh(G.ball, mat);
    m.position.set(p.x + side * (0.2 + Math.random() * 0.15) * bot.scale, p.y + 0.6 * bot.scale, p.z + (Math.random() - 0.5) * 0.3);
    m.scale.setScalar(0.08);
    office.add(m);
    puffs.push({ m, mat, t0: clockT.elapsedTime + i * 0.12, life: 1.6, vx: side * (0.25 + Math.random() * 0.3), vz: (Math.random() - 0.5) * 0.2 });
  }
}

// A robot that isn't walking: typing, a raised hand while it waits on you, idle fidgets (looking around,
// stretching), and short moments when its status changes (a hop when it answers, a shake when it errors).
function animateBot(bot, t) {
  const typing = bot.state === "working" && bot.sitting;
  let y = bot.target.pos.y + (typing ? Math.max(0, Math.sin(t * 4 + bot.phase)) * 0.02 : 0);
  const armX = [0, 1].map((i) => (typing ? 0.9 + Math.sin(t * 14 + i * 2 + bot.phase) * 0.12 : 0));
  const armZ = [-0.18, 0.18];
  let headY = 0;
  let wobble = 0;
  if (bot.state === "needs_approval") { // right hand up, waving
    armX[1] = 2.9;
    armZ[1] = 0.18 + 0.3 * Math.sin(t * 7 + bot.phase);
  }
  if (bot.state === "error" && t > bot.nextPuff) {
    puff(bot, 3);
    bot.nextPuff = t + 4 + Math.random() * 2;
  }
  const calm = RESTING.has(bot.state) || bot.state === "answered";
  if (bot.fidget) {
    const f = bot.fidget;
    const k = (t - f.t0) / f.dur;
    if (k >= 1 || !calm) bot.fidget = null;
    else {
      const e = Math.sin(Math.PI * k);
      if (f.kind === "look") headY = f.dir * 0.75 * e;
      else { armX[0] = armX[1] = 2.8 * e; armZ[0] = -0.18 - 0.35 * e; armZ[1] = 0.18 + 0.35 * e; }
    }
  } else if (calm && t > bot.nextFidget) {
    bot.fidget = Math.random() < 0.65
      ? { kind: "look", t0: t, dur: 2.4, dir: Math.random() < 0.5 ? -1 : 1 }
      : { kind: "stretch", t0: t, dur: 1.5 };
    bot.nextFidget = t + 6 + Math.random() * 10;
  }
  if (bot.moment) {
    const m = bot.moment;
    const k = (t - m.t0) / m.dur;
    if (k >= 1) bot.moment = null;
    else if (m.kind === "hop") {
      y += Math.abs(Math.sin(k * Math.PI * 2)) * 0.22 * (1 - 0.4 * k) * (bot.scale / BOT_SCALE);
      const up = Math.min(1, Math.sin(Math.PI * k) * 2);
      armX[0] = armX[1] = 2.7 * up;
      armZ[0] = -0.18 - 0.4 * up;
      armZ[1] = 0.18 + 0.4 * up;
    } else wobble = Math.sin(t * 45) * 0.14 * (1 - k);
  }
  bot.g.position.y = y;
  bot.arms.forEach((a, i) => { a.rotation.x = armX[i]; a.rotation.z = armZ[i]; });
  bot.head.rotation.y = headY;
  bot.g.rotation.z = wobble;
}

function level(st, t, phase) {
  if (reduceMotion) return { working: 1, needs_approval: 1.4, answered: 0.9, error: 1.4, idle: 0.25, no_update: 0 }[st] ?? 0;
  switch (st) {
    case "working": return 0.9 + 0.4 * Math.sin(t * 3 + phase);
    case "needs_approval": return Math.sin(t * 5 + phase) > -0.1 ? 1.8 : 0.1;
    case "answered": return 0.9;
    case "error": return 1.3 + 0.5 * Math.sin(t * 10 + phase);
    case "idle": return 0.25;
    default: return 0;
  }
}

// ======================================================================
// Camera, theme, picking, render loop
// ======================================================================

function fitCamera(reset) {
  const w = wrap.clientWidth || 1;
  const hgt = wrap.clientHeight || 1;
  renderer.setSize(w, hgt, false);
  composer.setPixelRatio(renderer.getPixelRatio());
  composer.setSize(w, hgt);
  labels.setSize(w, hgt);
  camera.aspect = w / hgt;
  camera.updateProjectionMatrix();
  home = homeView();
  controls.maxDistance = home.dist * 2.2;
  if (!reset) return;
  fly = null;
  controls.target.copy(home.t);
  camera.position.copy(home.p);
  controls.minDistance = 3; // close enough to read a robot's face
  controls.update();
}

// The whole-office view for the current window size (worked out on a copy of the camera).
let home = null;
function homeView() {
  const cam = camera.clone();
  const c = extent.getCenter(new THREE.Vector3());
  const t = new THREE.Vector3(c.x, 0, c.z + 0.5);
  const corners = [];
  for (const x of [extent.min.x, extent.max.x]) for (const y of [0, 2]) for (const z of [extent.min.z, extent.max.z]) corners.push(new THREE.Vector3(x, y, z));
  let dist = 60;
  for (let i = 0; i < 10; i++) {
    cam.position.copy(VIEW_DIR).multiplyScalar(dist).add(t);
    cam.lookAt(t);
    cam.updateMatrixWorld();
    let m = 0;
    for (const p of corners) {
      const v = p.clone().project(cam);
      m = Math.max(m, Math.abs(v.x), Math.abs(v.y));
    }
    dist *= m / 0.94;
  }
  return { t, p: cam.position.clone(), dist };
}

// Home button / Esc: let go of the robot and fly back out to the whole office
function goHome() {
  boardTour = -1;
  if (app.selected) select(null);
  if (!home || app.view !== "3d") return;
  if (reduceMotion) {
    fly = null;
    controls.target.copy(home.t);
    camera.position.copy(home.p);
    return;
  }
  fly = { k: 0, fromT: controls.target.clone(), fromP: camera.position.clone(), toT: home.t.clone(), toP: home.p.clone() };
}
// ---------- looking at the boards ----------
// The Boards button (or B; Shift+B goes back) flies to each room's board in turn, the Money board included, square on
// and close enough to read. Clicking a board on a wall does the same; clicking it again opens its desk. The arrow
// keys slide the view left, right, in and out (when you aren't typing somewhere).
let boardTour = -1;
function boardOrder() {
  const all = Object.entries(boardScreens).map(([room, s]) => [room, s]);
  if (moneyScreen) all.push(["money", moneyScreen]);
  // back row first, each row left to right, as the rooms sit in the office
  return all.map(([room, s]) => [room, s.head.plane.getWorldPosition(new THREE.Vector3())])
    .sort((a, b) => Math.round(a[1].z) - Math.round(b[1].z) || a[1].x - b[1].x);
}
function boardShot(room) {
  const s = room === "money" ? moneyScreen : boardScreens[room];
  if (!s) return null;
  const toT = s.head.plane.getWorldPosition(new THREE.Vector3());
  toT.y -= 0.3; // the middle of the screen and its ticker
  // back far enough that the 6-wide screen fits the window both ways, a little above it, looking slightly down
  const vfov = THREE.MathUtils.degToRad(camera.fov);
  const hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect);
  const dist = 1.12 * Math.max(3.2 / Math.tan(hfov / 2), 1.2 / Math.tan(vfov / 2));
  return { toT, toP: toT.clone().add(new THREE.Vector3(0, 0.4, 1).normalize().multiplyScalar(dist)) };
}
function boardFramed(room) {
  const shot = boardShot(room);
  return !!shot && camera.position.distanceTo(shot.toP) < 1.5 && controls.target.distanceTo(shot.toT) < 1;
}
function flyToBoard(room) {
  const shot = boardShot(room);
  if (!shot || app.view !== "3d") return;
  const order = boardOrder();
  boardTour = order.findIndex(([r]) => r === room);
  if (app.selected) select(null);
  if (reduceMotion) {
    fly = null;
    controls.target.copy(shot.toT);
    camera.position.copy(shot.toP);
    return;
  }
  fly = { k: 0, fromT: controls.target.clone(), fromP: camera.position.clone(), toT: shot.toT, toP: shot.toP };
}
function nextBoard(step = 1) {
  const order = boardOrder();
  if (!order.length) return;
  flyToBoard(order[(Math.max(-1, boardTour) + step + order.length) % order.length][0]);
}
// slide the camera and what it looks at along the floor: right/left across the screen, forward/back into the office
function slideView(right, forward) {
  const d = camera.position.distanceTo(controls.target);
  const across = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0).setY(0).normalize();
  const ahead = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), across).normalize();
  const move = across.multiplyScalar(right * d * 0.08).add(ahead.multiplyScalar(forward * d * 0.08));
  fly = null;
  controls.target.add(move);
  camera.position.add(move);
}
let boardsBtnShown = false;
function updateBoardsButton() {
  const show = app.view === "3d" && (Object.keys(boardScreens).length > 0 || !!moneyScreen);
  if (show !== boardsBtnShown) {
    boardsBtnShown = show;
    $("boards-btn").hidden = !show;
  }
}

let homeShown = false;
function updateHomeButton() {
  const away = !!home && !drift && (camera.position.distanceTo(home.p) > 1.5 || controls.target.distanceTo(home.t) > 1);
  if (away !== homeShown) {
    homeShown = away;
    $("home-btn").hidden = !away;
  }
}

function applyTheme() {
  document.documentElement.dataset.theme = app.theme;
  document.querySelectorAll("[data-theme-btn]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeBtn === app.theme)));
  const t = THEMES[app.theme];
  scene.background = new THREE.Color(t.bg);
  hemi.intensity = t.hemi;
  sun.intensity = t.sun;
  bloom.strength = t.bloom;
  M.floor.color.setHex(t.floor);
  M.wall.color.setHex(t.wall);
  M.grid.color.setHex(t.grid);
  M.neon.color.setHex(t.neon);
  M.neon.emissive.setHex(t.neon);
  M.neon.emissiveIntensity = t.neonI;
  sun.color.setHex(t.sunHex);
  M.glass.color.setHex(t.glass);
  M.glass.opacity = t.glassA;
  for (const k of ["frame", "path", "trunk", "tree", "tree2", "rug", "wood"]) M[k].color.setHex(t[k]);
  M.lawn.color.setHex(t.grass);
  M.lamp.emissiveIntensity = t.lampI;
  M.pane.emissiveIntensity = t.lampI * 0.35; // lit windows at night, plain glass by day
  const black = new THREE.Color(0x000000);
  const white = new THREE.Color(0xffffff);
  for (const { mat, base, fixed } of roomFloors) mat.color.copy(base).lerp(t.mix >= 0 ? black : white, Math.abs(t.mix) * (fixed ? 0.3 : 1));
  for (const n of roomNeons) n.emissiveIntensity = app.theme === "night" ? 1.6 : 0.8;
  if (skylineMat) skylineMat.color.setScalar(app.theme === "day" ? 0.85 : 1);
  if (sign) {
    if (app.theme === "day") sign.mat.color.setHex(0x0b1220); // dark lettering by day
    else sign.mat.color.setScalar(app.theme === "night" ? 1.8 : 1.0); // above 1 makes it glow
  }
}

const ray = new THREE.Raycaster();
const pointer = new THREE.Vector2();
function pick(e) {
  const r = labels.domElement.getBoundingClientRect();
  pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(pointer, camera);
  const targets = [...bots.values()].map((b) => b.g);
  const hit = ray.intersectObjects(targets, true).find((i) => i.object.userData.agentId);
  return hit ? hit.object.userData.agentId : null;
}
// a screen under the pointer (call after pick(), which aims the ray)
function pickScreen() {
  const hit = ray.intersectObjects(clickScreens.map((x) => x.mesh), false)[0];
  return hit ? clickScreens.find((x) => x.mesh === hit.object) : null;
}
function openTab(id) {
  const tab = $(id);
  if (!tab) return;
  tab.click();
  $(tab.getAttribute("aria-controls"))?.scrollIntoView({ block: "nearest", behavior: reduceMotion ? "auto" : "smooth" });
}
let downAt = null;
labels.domElement.addEventListener("pointerdown", (e) => { downAt = [e.clientX, e.clientY]; });
labels.domElement.addEventListener("pointerup", (e) => {
  if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 5) return; // a drag, not a click
  const id = pick(e);
  const screen = id ? null : pickScreen();
  if (id) select(id, true, true);
  else if (screen?.agent && app.agents.some((a) => a.id === screen.agent)) select(screen.agent, true, true);
  else if (screen?.board && !boardFramed(screen.board)) flyToBoard(screen.board); // first click: read it up close
  else if (screen?.board && boardDesk(screen.board)) select(boardDesk(screen.board), true, true);
  else if (screen) openTab(screen.tab);
  else if (app.selected) select(null);
});
// Idle robots' name tags stay hidden until you point at the robot (or select it), so busy robots stand out.
let hoverId = null;
labels.domElement.addEventListener("pointermove", (e) => {
  hoverId = pick(e);
  labels.domElement.style.cursor = hoverId || pickScreen() ? "pointer" : "grab";
});
labels.domElement.addEventListener("pointerleave", () => { hoverId = null; });
// On the whole-office view the robots that need you keep a name tag, and so do the ones that just finished, with
// how long ago (point at any other to see its name); zoomed in, every robot that isn't resting has one.
// A phone's office is too small for the finished ones' tags as well; there they show once you zoom in.
// "Just finished" is the Answered state, which the Worker keeps for ANSWERED_IDLE_MIN (30 minutes unless set).
const ATTENTION = new Set(["needs_approval", "error"]);
let farView = null; // the labels are marked "far" on the whole-office view, where the styles keep them small
function updateTagVisibility() {
  const zoomed = !home || camera.position.distanceTo(controls.target) < home.dist * 0.5;
  if (farView !== !zoomed) {
    farView = !zoomed;
    labels.domElement.classList.toggle("far", farView);
  }
  for (const b of bots.values()) {
    const finished = b.state === "answered" && !b.parentId && !isPhone; // a session's subagents come and go too fast to tag
    const show = ATTENTION.has(b.state) || finished || b.id === app.selected || b.id === hoverId || (zoomed && !RESTING.has(b.state));
    if (b.tag.visible !== show) b.tag.visible = show;
  }
}

new ResizeObserver(() => fitCamera(false)).observe(wrap);

const clockT = new THREE.Clock();
setInterval(() => drawTv(), 15_000); // the TV's clock, and its turn between the office and Chief's brief
// How busy the office is, 0 to 1, for the server racks: working robots (subagents too), robots waiting on
// you, and check-ins in the last 5 minutes. Worked out on each refresh.
let serverLoad = 0;
let ledPhase = 0;
function updateServerLoad() {
  const busy = app.agents.filter((a) => stateOf(a) === "working").length;
  const waiting = app.agents.filter((a) => stateOf(a) === "needs_approval").length;
  const recent = app.events.filter((e) => Date.now() - e.ts < 5 * 60_000).length;
  serverLoad = Math.min(1, (busy + waiting * 0.5 + recent * 0.25) / 6);
}

// After 30 s with no mouse, touch or keys, the camera sways slowly side to side around the whole office,
// like a screensaver. Any input stops it where it is (the Home button brings it back).
const DRIFT_AFTER_MS = 30_000;
const UP = new THREE.Vector3(0, 1, 0);
let lastInput = performance.now();
let drift = null;
for (const ev of ["pointerdown", "pointermove", "wheel", "keydown", "touchstart"]) {
  addEventListener(ev, () => { lastInput = performance.now(); drift = null; }, { capture: true, passive: true });
}
function updateDrift(dt) {
  if (reduceMotion || fly || app.selected || !home) { drift = null; return; }
  if (!drift) {
    if (homeShown || performance.now() - lastInput < DRIFT_AFTER_MS) return;
    drift = { phase: 0, ease: 0 };
  }
  drift.ease = Math.min(1, drift.ease + dt / 4); // eases in over 4 s
  drift.phase += dt * ((Math.PI * 2) / 80); // one sway every 80 s
  const angle = Math.sin(drift.phase) * 0.38 * drift.ease;
  camera.position.copy(home.p).sub(home.t).applyAxisAngle(UP, angle).add(home.t);
  controls.target.copy(home.t);
}
const ring = new THREE.Mesh(G.ring, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, depthWrite: false, depthTest: false }));
ring.renderOrder = 999; // drawn over furniture so you can always see which robot is selected
ring.rotation.x = -Math.PI / 2;
ring.visible = false;
scene.add(ring);
let fly = null; // camera move in progress

renderer.setAnimationLoop(() => {
  if (app.view !== "3d") return;
  const dt = Math.min(clockT.getDelta(), 0.1);
  const t = clockT.elapsedTime;
  for (const bot of bots.values()) {
    if (bot.path.length) {
      // walking
      const next = bot.path[0];
      const p = bot.g.position;
      const flat = new THREE.Vector3(next.x - p.x, 0, next.z - p.z);
      const dist = flat.length();
      const step = 4.5 * dt;
      if (dist <= step) {
        p.x = next.x; p.z = next.z;
        bot.path.shift();
        if (!bot.path.length) {
          p.y = bot.target.pos.y;
          bot.g.rotation.y = bot.target.face;
          setPose(bot, bot.target.sit);
          bot.legs.forEach((l) => { l.rotation.x = bot.sitting ? -Math.PI / 2 : 0; });
        }
      } else {
        flat.multiplyScalar(step / dist);
        p.x += flat.x; p.z += flat.z;
        p.y = bot.standY + Math.abs(Math.sin(t * 12)) * 0.05 * (bot.scale / BOT_SCALE);
        bot.g.rotation.y = Math.atan2(-flat.x, -flat.z);
        bot.legs.forEach((l, i) => { l.rotation.x = Math.sin(t * 12 + i * Math.PI) * 0.6; });
        bot.arms.forEach((a, i) => { a.rotation.x = -Math.sin(t * 12 + i * Math.PI) * 0.5; a.rotation.z = (i ? 1 : -1) * 0.18; });
        bot.head.rotation.y = 0;
        bot.g.rotation.z = 0;
      }
    } else if (!reduceMotion) {
      animateBot(bot, t);
    }
    if (bot.grow < 1) {
      bot.grow = Math.min(1, bot.grow + dt / 0.45);
      bot.g.scale.setScalar(bot.scale * (1 - (1 - bot.grow) ** 3));
    }
    const l = level(bot.state, t, bot.phase);
    bot.lampMat.emissiveIntensity = l * 2.2;
    bot.eyeMat.emissiveIntensity = RESTING.has(bot.state) ? 0.5 : 0.8 + l * 0.9;
    if (bot.desk.screenMat) bot.desk.screenMat.emissiveIntensity = bot.state === "working" ? 0.75 : RESTING.has(bot.state) ? 0.5 : 0.5 + l * 0.6;
    if (bot.alert.visible && !reduceMotion) {
      bot.alert.position.y = 1.0 + Math.sin(t * 3 + bot.phase) * 0.04;
      bot.alert.rotation.y = t * 2;
    }
    if (bot.beam) updateBeam(bot, t);
  }
  if (!reduceMotion) {
    // server racks: dim and slow when the office is quiet, bright and fast when bots are busy
    ledPhase += dt * (0.25 + serverLoad * 2.75);
    M.led.forEach((m, i) => { m.emissiveIntensity = 0.5 + serverLoad * 0.9 + Math.max(0, Math.sin(ledPhase * (2.3 + i * 1.3) + i * 1.7)) * (1.2 + serverLoad * 1.4); });
    for (const s of ambientScreens) s.mat.emissiveIntensity = 0.1 + 0.12 * (0.5 + 0.5 * Math.sin(t * 0.6 + s.phase));
    CODE_TEXES.forEach((tx, i) => { tx.offset.y -= dt * (0.05 + i * 0.015); });
  }
  if (puffs.length) {
    puffs = puffs.filter((pf) => {
      const k = (t - pf.t0) / pf.life;
      if (k >= 1) { office.remove(pf.m); pf.mat.dispose(); return false; }
      if (k < 0) return true; // not started yet
      pf.m.position.x += pf.vx * dt;
      pf.m.position.z += pf.vz * dt;
      pf.m.position.y += 0.45 * dt;
      pf.m.scale.setScalar(0.08 + k * 0.32);
      pf.mat.opacity = 0.7 * (1 - k);
      return true;
    });
  }
  // ring under the selected robot
  const sel = app.selected && bots.get(app.selected);
  ring.visible = !!sel;
  if (sel) {
    const wp = sel.g.getWorldPosition(new THREE.Vector3());
    ring.position.set(wp.x, 0.1, wp.z);
    ring.material.color.set(STATES[sel.state]?.hex ?? "#ffffff");
    ring.scale.setScalar((reduceMotion ? 1 : 1 + Math.sin(t * 4) * 0.06) * (sel.scale / BOT_SCALE));
  }
  // camera move
  if (fly) {
    fly.k = Math.min(1, fly.k + dt / 0.9);
    const e = fly.k < 0.5 ? 2 * fly.k * fly.k : 1 - (-2 * fly.k + 2) ** 2 / 2;
    controls.target.lerpVectors(fly.fromT, fly.toT, e);
    camera.position.lerpVectors(fly.fromP, fly.toP, e);
    if (fly.k >= 1) fly = null;
  }
  updateDrift(dt);
  if (!reduceMotion) for (const s of Object.values(boardScreens)) s.tick.tex.offset.x += dt * 0.025;
  if (!reduceMotion && moneyScreen) {
    moneyScreen.tick.tex.offset.x += dt * 0.025;
    if (moneyScreen.flash) moneyScreen.head.mat.color.setScalar(0.82 + 0.3 * Math.max(0, Math.sin(t * 8)));
  }
  updateConfetti(dt);
  controls.update();
  updateHomeButton();
  updateBoardsButton();
  composer.render();
  updateTagVisibility();
  labels.render(scene, camera);
  spreadTags();
});

// Robots side by side have tags in the same spot on screen. Each frame, a tag that would cover a tag
// nearer the bottom of the screen moves up until it's clear, at any zoom, with a thin line back down to
// its robot. The selected robot's tag never moves; the tags of robots that need you are placed next, so they
// stay by their robots and the others (one that just finished, say) move for them; resting robots' tags
// move first, and also stay off the room signs.
// A room sign under a desk robot's tag slides sideways (up to ROOM_SLIDE px; less on a phone, where that far
// is another room) to the nearest clear spot; one that still covers a name tag fades behind it.
const ROOM_SLIDE = 160, ROOM_SLIDE_PHONE = 48;
const overlaps = (a, b, gap = 2) => a.left < b.right + gap && a.right > b.left - gap && a.top < b.bottom + gap && a.bottom > b.top - gap;
function spreadTags() {
  const rooms = [];
  for (const el of roomTags) {
    if (el.style.display === "none") continue;
    const r = el.getBoundingClientRect();
    const dx = el._dx || 0; // how far it slid last frame
    if (r.width) rooms.push({ el, left: r.left, right: r.right, top: r.top, bottom: r.bottom, dx });
  }
  const tags = [];
  for (const b of bots.values()) {
    if (b.el.style.display === "none") continue;
    const r = b.el.getBoundingClientRect();
    if (!r.width) continue;
    const shift = b.shift || 0;
    const rest = b.el.classList.contains("rest");
    // 0: the selected robot's tag stays put; 1: robots that need you; 2: other robots at desks; 3: resting robots
    const rank = b.el.classList.contains("on") ? 0 : rest ? 3 : ATTENTION.has(b.state) ? 1 : 2;
    tags.push({ b, rank, avoidRooms: rest, left: r.left, right: r.right, bottom: r.bottom + shift, h: r.height, shift });
  }
  tags.sort((p, q) => (p.rank - q.rank) || (q.bottom - p.bottom)); // by rank, then from the bottom up
  const placed = [];
  const blockers = (t) => (t.avoidRooms ? [...rooms, ...placed] : placed);
  for (const t of tags) {
    let bottom = t.bottom;
    if (t.rank) {
      for (let moved = true, tries = 0; moved && tries < 40; tries++) {
        moved = false;
        for (const p of blockers(t)) {
          if (t.left < p.right + 3 && t.right > p.left - 3 && bottom > p.top - 2 && bottom - t.h < p.bottom + 2) {
            bottom = p.top - 2;
            moved = true;
          }
        }
      }
    }
    placed.push({ left: t.left, right: t.right, top: bottom - t.h, bottom, rest: t.avoidRooms });
    const shift = Math.round(t.bottom - bottom);
    if (shift !== t.shift) {
      t.b.shift = shift;
      t.b.el.style.marginTop = shift ? `${-shift}px` : "";
      t.b.el.style.setProperty("--lift", `${shift}px`);
      t.b.el.classList.toggle("lifted", shift > 6); // draws the line down to its robot
    }
  }
  // room signs give way to desk robots' tags (resting tags already moved off them)
  const desks = placed.filter((p) => !p.rest);
  const slid = [];
  for (const rm of rooms) {
    const at = (dx) => ({ left: rm.left - rm.dx + dx, right: rm.right - rm.dx + dx, top: rm.top, bottom: rm.bottom });
    const clear = (dx) => !desks.some((p) => overlaps(p, at(dx), 2)) && !slid.some((s) => overlaps(s, at(dx), 6));
    let dx = 0;
    if (!clear(0)) {
      dx = rm.dx && Math.abs(rm.dx) <= (isPhone ? ROOM_SLIDE_PHONE : ROOM_SLIDE) && clear(rm.dx) ? rm.dx : 0; // keep last frame's spot while it works, so signs don't jitter
      for (let step = 8; !dx && step <= (isPhone ? ROOM_SLIDE_PHONE : ROOM_SLIDE); step += 8) dx = clear(-step) ? -step : clear(step) ? step : 0;
    }
    if (dx !== rm.dx) {
      rm.el._dx = dx;
      rm.el.style.marginLeft = dx ? `${dx}px` : "";
    }
    Object.assign(rm, at(dx));
    slid.push(rm);
    const under = placed.some((p) => overlaps(p, rm, 0));
    if (rm.el.classList.contains("under") !== under) rm.el.classList.toggle("under", under);
    rm.el.style.zIndex = under ? "0" : "100000"; // the label renderer re-sorts depth every frame
  }
}

function focusOn(id) {
  const bot = bots.get(id);
  if (!bot || app.view !== "3d") return;
  // aim at where the robot is going, so a walking robot is still framed when it arrives
  const toT = bot.path.length && bot.target
    ? office.localToWorld(bot.target.pos.clone())
    : bot.g.getWorldPosition(new THREE.Vector3());
  toT.y = 0.7;
  if (bot.beam) toT.y = 0.5;
  if (isPhone && app.selected === id) toT.z += 2.6; // aim in front of it, so it sits above the card's bottom sheet
  const toP = toT.clone().add(FOCUS_DIR.clone().multiplyScalar(bot.beam ? 7.5 : 9));
  if (reduceMotion) {
    controls.target.copy(toT);
    camera.position.copy(toP);
    return;
  }
  fly = { k: 0, fromT: controls.target.clone(), fromP: camera.position.clone(), toT, toP };
}

// ======================================================================
// Header, panel, list view
// ======================================================================

function select(id, flyTo = false, keep = false) {
  app.selected = id && (keep || app.selected !== id) ? id : null;
  removeArmed = null;
  for (const [aid, bot] of bots) bot.el.classList.toggle("on", aid === app.selected);
  if (flyTo && app.selected) focusOn(app.selected);
  renderTeam();
  renderList();
  renderCard();
  if (app.selected) loadPcTasks();
}

// the selected robot's card: it slides over the side panel (a sheet on phones). What it's doing and its main buttons
// up top; the rest folds under Details, which stays open across refreshes once you open it.
let removeArmed = null;
const cardOpen = { more: false, steps: false };
function renderCard() {
  const card = $("card");
  const a = app.agents.find((x) => x.id === app.selected);
  document.body.classList.toggle("card-open", Boolean(a));
  if (!a) { card.hidden = true; return; }
  card.hidden = false;
  const st = STATES[stateOf(a)];
  const d = a.detail || {};
  const evs = app.events.filter((e) => e.agentId === a.id);
  const since = evs.find((e) => e.status === a.status)?.ts ?? a.updatedAt;
  const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
  const subs = app.agents.filter((x) => isSub(x) && x.detail.parent === a.id);
  const parent = isSub(a) ? app.agents.find((x) => x.id === d.parent) : null;
  const jump = (x, text) => h("button", { type: "button", class: "link", onclick: () => select(x.id, true, true) },
    h("span", { class: "dot", color: STATES[stateOf(x)].hex }), text);
  const facts = [
    ["Task", isSub(a) ? d.task : null],
    ["Started by", isSub(a) ? (parent ? jump(parent, parent.name) : d.parentName) : null],
    ["Type", isSub(a) && d.type !== nameOf(a) ? d.type : null],
    ["Subagents", subs.length ? h("span", { class: "links" }, subs.map((x) => jump(x, `${nameOf(x)}: ${STATES[stateOf(x)].label}`))) : null],
    ["Report", d.report],
    ["Schedule", d.schedule ? scheduleText(a, d) : null],
    ["On your PC", taskFor(a) ? taskText(taskFor(a)) : null],
    ["Computer", botPcText(d.pc)],
    ["App", d.app],
    ["Daily limit", limitFact(a)],
    ["Folder", d.folder],
    ["Session", d.session ? d.session.slice(0, 8) : ""],
    ["Permissions", d.mode],
    ["Tool", d.tool],
    ["Working on", d.target],
    ["Note", d.note],
  ].filter(([, v]) => v);
  const steps = Array.isArray(d.steps) ? d.steps : [];
  const armed = removeArmed === a.id;
  const live_ = liveUrl(a);
  const askRc = !live_ && !isSub(a) && a.system === "Claude Code" && d.folder;
  const waiting = !isSub(a) && stateOf(a) === "needs_approval";
  const keep = (k) => (e) => { cardOpen[k] = e.target.open; };
  card.replaceChildren(...[
    h("header", { class: "card-top", color: st.hex },
      h("div", { class: "card-head" },
        h("h2", {}, h("span", { class: "dot", color: st.hex }), a.name),
        h("p", { class: "meta" },
          h("b", { color: st.hex }, st.label),
          live(since, { fmt: "span", before: "for " }),
          badge(a.system),
          h("span", {}, a.group))),
      h("button", { type: "button", class: "x", "aria-label": "Close (Esc)", title: "Close (Esc)", onclick: () => select(null) }, "\u00d7")
    ),
    h("p", { class: "doing" }, a.message || "No message yet."),
    progressView(a),
    whyBox(a),
    waiting ? askView(a) : listView(a),
    sideView(a),
    waiting ? null : pictureView(a),
    waiting && d.hold ? h("p", { class: "hint" }, "This waits here until you mark it seen. The bot repeating the same request won't bring it back; something new will.") : null,
    !waiting && !isSub(a) && d.snooze ? snoozedView(a) : null,
    seenState.note && seenState.id === a.id ? h("p", { class: "hint warn", role: "status" }, seenState.note) : null,
    snoozeState.note && snoozeState.id === a.id ? h("p", { class: "hint warn", role: "status" }, snoozeState.note) : null,
    h("div", { class: "actions" },
      live_ ? h("a", { class: "btn btn-solid", href: live_, target: "_blank", rel: "noopener noreferrer", title: "Type to it, approve and stop it on claude.ai/code" }, "Open live session \u2197") : null,
      whyKind(a) ? whyButton(a, whyKind(a)) : null,
      waiting ? h("button", {
        type: "button", class: "btn", disabled: seenState.busy,
        title: "You've seen what it's waiting on. The desk goes idle until the bot asks for something new.",
        onclick: () => markSeen(a),
      }, seenState.busy && seenState.id === a.id ? "Marking\u2026" : "Mark seen") : null,
      ...(waiting && !inSession(a) ? snoozeButtons(a) : []),
      h("button", { type: "button", class: live_ ? "btn" : "btn btn-solid", onclick: () => openTerminal(a.id) }, term.id === a.id ? "Terminal is open" : "Open terminal"),
      d.lastReport?.id ? h("button", { type: "button", class: "btn", title: d.lastReport.title, onclick: () => openReport(a.id, d.lastReport.id) }, "Read report") : null,
      ...taskButtons(a),
      app.view === "3d" ? h("button", { type: "button", class: "btn", onclick: () => focusOn(a.id) }, "Find in office") : null,
      app.view === "list" ? h("button", { type: "button", class: "btn", onclick: () => seeInOffice(a.id) }, "See in office") : null
    ),
    h("details", { class: "more", open: cardOpen.more ? "" : null, ontoggle: keep("more") },
      h("summary", {}, "Details"),
      h("p", { class: "meta" }, live(a.updatedAt, { before: "Last report ", after: " ago" })),
      facts.length ? h("dl", {}, facts.map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])) : null,
      steps.length > 1 ? h("details", { open: cardOpen.steps ? "" : null, ontoggle: keep("steps") },
        h("summary", {}, `Recent steps (${steps.length})`),
        h("ol", { class: "steps" }, steps.map((x) => h("li", {},
          h("span", { class: "dot", color: (STATES[x.s] ?? STATES.idle).hex }),
          h("span", {}, x.m || STATES[x.s]?.label || ""),
          h("time", {}, time(x.t)))))
      ) : null,
      askRc ? h("p", { class: "hint" }, "To type to this session from here, run /rc in it (or turn on Remote Control for all sessions).") : null,
      h("div", { class: "actions" }, h("button", {
        type: "button",
        class: armed ? "btn danger" : "btn",
        onclick: () => (armed ? removeAgent(a) : ((removeArmed = a.id), renderCard())),
      }, armed ? "Click again to remove" : "Remove from office"))
    ),
  ].filter(Boolean));
}

// ======================================================================
// What a waiting bot needs from you, from the "ask" it sends with its check-in: what to do, the things
// waiting (picks, applications, emails, an episode) and a link. Shown on its card and in the Inbox.

const linkOk = (u) => /^https?:\/\//i.test(String(u || ""));
// A live Claude Code session waits for you to approve or deny in the session. A scheduled bot that runs on
// Claude Code (Job Hunter, Chief) has finished and waits with a report or brief, like any other bot.
const inSession = (a) => a?.system === "Claude Code" && (/^(cc|sub)-/.test(String(a.id || "")) || isSub(a)
  || (!!a.detail?.folder && !a.detail?.schedule && !a.detail?.lastReport)); // the demo's sessions have no cc- id
const extLink = (u, text, cls) => h("a", { class: cls, href: u, target: "_blank", rel: "noopener noreferrer" }, text);

function askView(a, { actions = false } = {}) {
  const ask = a.detail?.ask || {};
  const items = Array.isArray(ask.items) ? ask.items : [];
  const claude = inSession(a);
  const report = a.detail?.lastReport?.id ? a.detail.lastReport : null;
  const todo = ask.do || (claude ? "Open its session to approve or deny what it wants to do."
    : report ? "It finished and left you a report. Read it, then click Mark seen. It comes back only if the bot asks for something new."
    : "When you've handled it, click Mark seen. It comes back only if the bot asks for something new.");
  const count = items.length + (Number(ask.more) || 0);
  return h("section", { class: "ask", "aria-label": `What ${a.name} needs from you` },
    h("h3", {}, count ? `Waiting on you (${count})` : "Waiting on you"),
    h("p", { class: "ask-do" }, todo),
    items.length ? h("ol", { class: "ask-items" }, items.map(itemView)) : null,
    ask.more ? h("p", { class: "ask-note" }, `and ${ask.more} more`) : null,
    pictureView(a),
    (linkOk(ask.link?.u) || actions) ? h("div", { class: "ask-actions" },
      linkOk(ask.link?.u) ? extLink(ask.link.u, `${ask.link.t || "Open"}\u00a0\u2197`, "btn btn-solid") : null,
      actions && report && !ask.do ? h("button", { type: "button", class: "btn btn-solid", title: report.title, onclick: () => openReport(a.id, report.id) }, "Read report") : null,
      actions && !claude ? h("button", { type: "button", class: "btn", disabled: seenState.busy, onclick: () => markSeen(a) },
        seenState.busy && seenState.id === a.id ? "Marking\u2026" : "Mark seen") : null,
      ...(actions && !claude ? snoozeButtons(a) : []),
      actions ? h("button", { type: "button", class: "btn", onclick: () => select(a.id, true, true) }, "Open its card") : null) : null,
    actions && seenState.note && seenState.id === a.id ? h("p", { class: "ask-note warn", role: "status" }, seenState.note) : null,
    actions && snoozeState.note && snoozeState.id === a.id ? h("p", { class: "ask-note warn", role: "status" }, snoozeState.note) : null);
}

// Where a bot is in its run, from the "progress" it sends while working ({step, of, label, pct}): one segment
// per step, the current one filling with pct. My Channel sends narration, pictures, video, thumbnail, description.
function progressView(a) {
  const p = a.detail?.progress;
  if (!p || stateOf(a) !== "working" || !(p.of >= 1) || !(p.step >= 1)) return null;
  const pct = Number.isFinite(p.pct) ? p.pct : null;
  const overall = Math.round(100 * Math.min(1, (p.step - 1 + (pct ?? 0) / 100) / p.of));
  const label = `Step ${p.step} of ${p.of}${p.label ? `: ${p.label}` : ""}${pct !== null ? ` \u00b7 ${pct}%` : ""}`;
  return h("div", { class: "progress", role: "progressbar", "aria-label": label, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(overall) },
    h("div", { class: "progress-steps" }, Array.from({ length: p.of }, (_, i) => h("span", {
      class: i < p.step - 1 ? "done" : i === p.step - 1 ? "now" : "",
    }, i === p.step - 1 ? h("i", { width: `${pct ?? 50}%` }) : null))),
    h("p", { class: "progress-label" }, label));
}

// A picture a bot put on its card (My Channel's contact sheet: every picture of an episode, numbered), so you can
// check the pictures from your phone. Served only after you log in; the public demo has none.
function pictureView(a) {
  const p = a.detail?.picture;
  if (!p?.id || app.demo) return null;
  const src = `/api/picture/${encodeURIComponent(p.id)}`;
  return h("figure", { class: "pic" },
    h("a", { href: src, target: "_blank", rel: "noopener noreferrer", title: "Open it full size" },
      h("img", { src, alt: p.title || "Picture", loading: "lazy", decoding: "async" })),
    h("figcaption", {}, h("span", {}, p.title || "Picture"), live(p.t, { after: " ago" })));
}

// one listed item: its title (linked if it has a link), second line, and its buttons
const itemView = (it) => h("li", {},
  linkOk(it.u) ? extLink(it.u, `${it.t}\u00a0\u2197`, "ask-t") : h("span", { class: "ask-t" }, it.t),
  it.s ? h("span", { class: "ask-s" }, it.s) : null,
  fileButtons(fileOf(it)),
  itemButtons(it),
  betButton(it));

// Log my bet, next to a Kalshi pick a desk lists (the paper desk's picks say their market, side and price: it.b).
// It opens the Money tab's bet form with the market, side and name filled in. You enter what you paid, how many
// contracts and the fee, then Log bet. Nothing is logged until then, and nothing here ever places a bet.
function betButton(it) {
  if (!it.b?.ticker || (pcTasks.off && !app.demo)) return null;
  loadPanel(moneyView, () => "/api/money", demoMoney, 300_000, renderMoney); // which picks are in the ledger already
  const logged = betLogged(it.b);
  return h("span", { class: "ask-file" },
    logged ? h("span", { class: "ask-done", title: "Your ledger has a bet on this market and side" }, "\u2713 Logged") : null,
    h("button", { type: "button", class: "btn",
      title: "You placed this bet yourself: log it in your P&L ledger. This never places a bet.",
      onclick: () => startBet(it) }, logged ? "Log another" : "Log my bet"));
}

// Is a bet on this market and side in your ledger? The Money tab's open bets and latest results name their Kalshi market.
function betLogged(b) {
  const m = moneyView.data?.money;
  return [...(m?.open || []), ...(m?.recent || [])].some((x) => x.ticker === b.ticker && String(x.side).toLowerCase() === b.side);
}

function startBet(it) {
  betBox.fill(it.b, it.t);
  showTab("tab-money", true);
  if (app.selected) select(null); // the card lies over the panel: close it, or the form is behind it
  betBox.scrollIntoView({ block: "start", behavior: reduceMotion ? "auto" : "smooth" });
  betBox.querySelector('input[name="price"]')?.focus({ preventScroll: true });
}

// A list a bot keeps on its card whatever its status (the Applications desk's "To submit")
function listView(a) {
  const l = a.detail?.list;
  if (!Array.isArray(l?.items) || !l.items.length) return null;
  const n = l.items.length + (Number(l.more) || 0);
  return h("section", { class: "ask list", "aria-label": l.title },
    h("h3", {}, `${l.title} (${n})`),
    h("ol", { class: "ask-items" }, l.items.map(itemView)),
    l.more ? h("p", { class: "ask-note" }, `and ${l.more} more`) : null);
}

// A second list another bot keeps on this desk's card (detail.side): Job Hunter's "New matches", from the
// Applications bot, each with Draft application.
function sideView(a) {
  const l = a.detail?.side;
  if (!Array.isArray(l?.items) || !l.items.length) return null;
  const n = l.items.length + (Number(l.more) || 0);
  return h("section", { class: "ask list side", "aria-label": l.title },
    h("h3", {}, `${l.title} (${n})`),
    l.items.some((it) => it.a === "draft") ? h("p", { class: "ask-do" },
      "Draft application has the Career agent tailor a CV and cover letter for it (20 to 40 minutes). It never submits: you do, then Mark applied.") : null,
    h("ol", { class: "ask-items" }, l.items.map(itemView)),
    l.more ? h("p", { class: "ask-note" }, `and ${l.more} more, which move up as these leave the list`) : null);
}

// Mark applied, next to an application you've submitted yourself: the PC helper sets that one row of
// the job tracker to "applied" and the Applications desk checks again. Same login checks as PowerShell.
// Draft application, next to a Job Hunter match: the PC helper starts the Career agent on it (job_drafts.py).
const itemState = { busy: "", note: "", noteFor: "", done: new Set() };

function itemButtons(it) {
  if (!["applied", "draft"].includes(it.a) || !it.k || (pcTasks.off && !app.demo)) return null;
  const draft = it.a === "draft";
  const note = itemState.noteFor === it.k && itemState.note ? h("span", { class: "ask-file-note", role: "status" }, itemState.note) : null;
  if (itemState.done.has(it.k)) return h("span", { class: "ask-file" }, h("span", { class: "ask-done" }, draft ? "\u2713 Drafting" : "\u2713 Marked applied"), note);
  const busy = itemState.busy === it.k;
  return h("span", { class: "ask-file" },
    draft ? null : h("button", { type: "button", class: "btn", title: "The cover letter drafted for it, read from your PC",
      onclick: () => readLetter(it) }, "Read it"),
    h("button", { type: "button", class: "btn", disabled: !!itemState.busy, "aria-busy": busy ? "true" : null,
      title: draft ? "The Career agent drafts a tailored CV and cover letter for it. It never submits anything."
        : "You've submitted it yourself: set its status to applied in the job tracker",
      onclick: () => markApplied(it) }, busy ? (draft ? "Starting\u2026" : "Marking\u2026") : (draft ? "Draft application" : "Mark applied")),
    note);
}

async function markApplied(it) {
  if (itemState.busy) return;
  Object.assign(itemState, { busy: it.k, note: "", noteFor: it.k });
  renderCard();
  renderCheckup();
  let ok = false;
  let note;
  if (app.demo) [ok, note] = [true, it.a === "draft" ? "The Career agent started drafting it (simulated)." : "Marked applied (simulated)."];
  else {
    try {
      const res = await fetch("/api/item", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: it.a === "draft" ? "draft" : "applied", key: it.k }),
      });
      const data = await res.json().catch(() => ({}));
      ok = !!data.ok;
      note = data.ok ? data.note || "Done." : data.error || `That didn't work (${res.status}).`;
    } catch {
      note = "Can't reach the HQ. Check your connection.";
    }
  }
  if (ok) itemState.done.add(it.k);
  Object.assign(itemState, { busy: "", note });
  renderCard();
  renderCheckup();
}

// Read it, next to an application waiting for you to submit: the cover letter drafted for it, read from your PC when
// you ask (the Worker's /api/letter) and shown in the report reader. The HQ keeps no copy.
const DEMO_LETTER = "Dear Acme Robotics team,\n\nI'm applying for the Software Engineering internship. This letter is simulated: on your own HQ, "
  + "Read it shows the cover letter your Career agent drafted, read from your PC.\n\n- **Agents:** a research agent that runs experiments overnight.\n"
  + "- **Data:** Python and SQL every day.\n\nKind regards,\n\nYou";

async function readLetter(it) {
  const mine = `letter:${it.k}`;
  reportView.agentId = mine;
  $("report-title").textContent = "Cover letter";
  $("report-meta").textContent = it.t || "";
  $("report-pick-label").hidden = true;
  $("report-body").replaceChildren(h("p", { class: "report-note" }, "Getting it from your PC\u2026"));
  if (!$("report").open) $("report").showModal();
  let data = { ok: true, text: DEMO_LETTER };
  if (!app.demo) {
    try {
      const res = await fetch("/api/letter", { method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: it.k }) });
      data = await res.json().catch(() => ({}));
      if (!data.ok && !data.error) data.error = `That didn't work (${res.status}).`;
    } catch {
      data = { ok: false, error: "Can't reach the HQ. Check your connection." };
    }
  }
  if (reportView.agentId !== mine) return; // closed, or a report was opened meanwhile
  $("report-body").replaceChildren(...(data.ok ? renderMarkdown(String(data.text || "")) : [h("p", { class: "report-note" }, data.error)]));
  if (data.ok) $("report-body").append(letterFix(it));
  $("report-body").scrollTop = 0;
}

// Ask for a change, under the letter you've just read: what you type goes to the Career agent on your PC (the Worker's
// /api/revise), which makes that one change to that one letter and rebuilds its PDF. It never submits. It reports on
// its desk in the Career room; then Read it again.
function letterFix(it) {
  const box = h("textarea", { rows: "2", maxlength: "500", "aria-label": "What should change in this letter",
    placeholder: "Something to fix? Say what should change, in your words" });
  const note = h("p", { class: "report-note", role: "status" });
  const send = h("button", { type: "button", class: "btn" }, "Ask for this change");
  send.addEventListener("click", async () => {
    const text = String(box.value || "").trim();
    if (text.length < 3) { note.textContent = "Say what to change first."; return; }
    send.disabled = true;
    note.textContent = "Asking the Career agent on your PC\u2026";
    let data = { ok: true, note: "The Career agent is changing it (simulated)." };
    if (!app.demo) {
      try {
        const res = await fetch("/api/revise", { method: "POST", credentials: "same-origin",
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: it.k, note: text }) });
        data = await res.json().catch(() => ({}));
        if (!data.ok && !data.error) data.error = `That didn't work (${res.status}).`;
      } catch {
        data = { ok: false, error: "Can't reach the HQ. Check your connection." };
      }
    }
    note.textContent = data.ok ? data.note || "The Career agent is on it." : data.error;
    send.disabled = !!data.ok; // started: one change at a time, and Read it again shows the result
    if (data.ok) box.value = "";
  });
  return h("div", { class: "letter-fix" }, box, send, note);
}

// Open / Show in folder, next to a file a bot listed (the video to watch, its thumbnail). The PC helper
// opens it there, through the same login checks as PowerShell, and only viewer files in your user folder.

const WIN_FILE = /^[A-Za-z]:\\[^\u0000-\u001f<>"|?*]+$/;
const fileOf = (it) => [it.f, it.s].find((x) => typeof x === "string" && WIN_FILE.test(x)) || "";
const fileState = { busy: "", note: "", noteFor: "" };

function fileButtons(path) {
  if (!path || (pcTasks.off && !app.demo)) return null;
  const btn = (how, label, title) => {
    const busy = fileState.busy === `${how}:${path}`;
    return h("button", { type: "button", class: "btn", title, disabled: !!fileState.busy, "aria-busy": busy ? "true" : null,
      onclick: () => openFile(path, how) }, busy ? "Opening\u2026" : label);
  };
  return h("span", { class: "ask-file" },
    btn("open", "Open", "Open it on your PC"),
    btn("reveal", "Show in folder", "Show it in File Explorer on your PC"),
    fileState.noteFor === path && fileState.note ? h("span", { class: "ask-file-note", role: "status" }, fileState.note) : null);
}

async function openFile(path, how) {
  if (fileState.busy) return;
  Object.assign(fileState, { busy: `${how}:${path}`, note: "", noteFor: path });
  renderCard();
  renderCheckup();
  let note;
  if (app.demo) note = how === "open" ? "Opened (simulated)." : "Shown in File Explorer (simulated).";
  else {
    try {
      const res = await fetch("/api/open", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, how }),
      });
      const data = await res.json().catch(() => ({}));
      note = data.ok ? data.note || "Done." : data.error || `That didn't work (${res.status}).`;
    } catch {
      note = "Can't reach the HQ. Check your connection.";
    }
  }
  Object.assign(fileState, { busy: "", note });
  renderCard();
  renderCheckup();
}

// the Inbox keeps an open "What's waiting" open across refreshes
const checkupOpen = new Set();
let checkupKey = "";

function waitingDetails(a) {
  const ask = a.detail?.ask || {};
  const n = (Array.isArray(ask.items) ? ask.items.length : 0) + (Number(ask.more) || 0);
  return h("details", {
    class: "ask-wrap", open: checkupOpen.has(a.id) || undefined,
    ontoggle: (e) => (e.target.open ? checkupOpen.add(a.id) : checkupOpen.delete(a.id)),
  }, h("summary", {}, n ? `What's waiting (${n})` : "What to do"), askView(a, { actions: true }));
}

// ======================================================================
// Mark seen: for a desk waiting on you (a video to review, picks at the review gate). The desk goes
// idle, and the bot repeating the same request doesn't bring it back (the Worker checks that).

const seenState = { id: "", busy: false, note: "" };

async function markSeen(a) {
  if (seenState.busy) return;
  Object.assign(seenState, { id: a.id, busy: true, note: "" });
  renderCard();
  renderCheckup();
  let data = {};
  let error = "";
  if (!app.demo) {
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(a.id)}/seen`, { method: "POST", credentials: "same-origin" });
      data = await res.json().catch(() => ({}));
      if (res.status === 401) error = "Log in to the HQ again, then try again.";
      else if (!res.ok) error = data.error || `The HQ didn't answer (${res.status}). Try again in a moment.`;
    } catch {
      error = "Couldn't reach the HQ. Check your connection and try again.";
    }
  }
  seenState.busy = false;
  if (error) {
    seenState.note = error;
    renderCard();
    renderCheckup();
    return;
  }
  const now = Date.now();
  const message = data.message || `Seen: ${a.message || "waiting on you"}`.slice(0, 140);
  const detail = { ...(a.detail || {}), seen: { m: a.message, t: now } };
  delete detail.hold;
  delete detail.ask;
  Object.assign(a, { status: data.status || "idle", state: data.status || "idle", message, updatedAt: now, detail });
  Object.assign(seenState, { id: "", note: "" });
  checkupOpen.delete(a.id);
  render();
}

// ======================================================================
// Snooze: hides what a desk is waiting on for an hour, until 7 PM, or until the morning summary. The Worker's
// cron brings it back (with a phone alert, except the morning one: the summary lists it). Bring it back now undoes it.

const snoozeState = { id: "", open: "", busy: "", note: "" };
const SNOOZES = [
  ["hour", "1 hour"],
  ["tonight", "Tonight, 7 PM"],
  ["morning", "Morning summary"],
];

function snoozeButtons(a) {
  const busy = snoozeState.id === a.id && snoozeState.busy;
  if (snoozeState.open !== a.id) {
    return [h("button", {
      type: "button", class: "btn", disabled: !!snoozeState.busy,
      title: "Hide this for now. It comes back by itself later.",
      onclick: () => { Object.assign(snoozeState, { open: a.id, id: a.id, note: "" }); renderCard(); renderCheckup(); },
    }, "Snooze")];
  }
  const now = new Date();
  const evening = now.getHours() * 60 + now.getMinutes() >= 18 * 60 + 45; // too late for "tonight"
  return [h("span", { class: "snooze-pick", role: "group", "aria-label": "Snooze until" },
    h("span", { class: "snooze-label" }, "Snooze:"),
    ...SNOOZES.filter(([k]) => !(k === "tonight" && evening)).map(([k, label]) => h("button", {
      type: "button", class: "btn", disabled: !!snoozeState.busy, "aria-busy": busy === k ? "true" : null,
      onclick: () => snoozeDesk(a, k),
    }, busy === k ? "Snoozing\u2026" : label)),
    h("button", {
      type: "button", class: "btn", "aria-label": "Don't snooze",
      onclick: () => { snoozeState.open = ""; renderCard(); renderCheckup(); },
    }, "\u00d7"))];
}

const whenText = (ts) => {
  const d = new Date(ts);
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString([], today ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" });
};

function snoozedView(a) {
  const s = a.detail.snooze;
  const busy = snoozeState.id === a.id && snoozeState.busy === "now";
  return h("div", { class: "snoozed" },
    h("p", { class: "hint" }, `Snoozed until ${whenText(s.until)}. ${s.quiet
      ? "It comes back in the morning summary."
      : "It comes back then, with a phone alert."} If the bot asks for something new before that, it shows right away.`),
    h("button", { type: "button", class: "btn", disabled: !!snoozeState.busy, onclick: () => snoozeDesk(a, "now") },
      busy ? "Bringing it back\u2026" : "Bring it back now"));
}

function demoSnooze(a, choice) {
  if (choice === "now") return { status: "needs_approval", message: a.detail?.snooze?.m || a.message };
  const d = new Date();
  if (choice === "hour") d.setTime(d.getTime() + 3600_000);
  else if (choice === "tonight") d.setHours(19, 0, 0, 0);
  else { if (d.getHours() * 60 + d.getMinutes() >= 8 * 60 + 15) d.setDate(d.getDate() + 1); d.setHours(8, 30, 0, 0); }
  const message = `Snoozed until ${whenText(d.getTime())}: ${a.message}`.slice(0, 140);
  return { status: "idle", message, snooze: { m: a.message, until: d.getTime(), quiet: choice === "morning", hold: !!a.detail?.hold, ask: a.detail?.ask } };
}

async function snoozeDesk(a, choice) {
  if (snoozeState.busy) return;
  Object.assign(snoozeState, { id: a.id, busy: choice, note: "" });
  renderCard();
  renderCheckup();
  let data = {};
  let error = "";
  if (app.demo) data = demoSnooze(a, choice);
  else {
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(a.id)}/snooze`, {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ for: choice }),
      });
      data = await res.json().catch(() => ({}));
      if (res.status === 401) error = "Log in to the HQ again, then try again.";
      else if (!res.ok) error = data.error || `The HQ didn't answer (${res.status}). Try again in a moment.`;
    } catch {
      error = "Couldn't reach the HQ. Check your connection and try again.";
    }
  }
  snoozeState.busy = "";
  if (error) {
    snoozeState.note = error;
    renderCard();
    renderCheckup();
    return;
  }
  const now = Date.now();
  const detail = { ...(a.detail || {}) };
  if (choice === "now") {
    const s = detail.snooze || {};
    delete detail.snooze;
    if (s.ask) detail.ask = s.ask;
    if (s.hold) detail.hold = true;
    Object.assign(a, { status: "needs_approval", state: "needs_approval", message: data.message || s.m || a.message, updatedAt: now, detail: data.detail || detail });
  } else {
    detail.snooze = data.snooze;
    delete detail.ask;
    delete detail.hold;
    Object.assign(a, { status: "idle", state: "idle", message: data.message || a.message, updatedAt: now, detail });
    checkupOpen.delete(a.id);
  }
  Object.assign(snoozeState, { id: "", open: "", note: "" });
  render();
}

// ======================================================================
// Daily spending limit, set on the card. In dollars at API prices; passing it sends one phone
// alert that day and shows in the Inbox and Usage. It never stops the bot.

const usd = (v) => `$${Number(v).toFixed(2)}`;
const limitEdit = { id: "", value: "", note: "", busy: false, focus: false, stop: false };
// "Stop it at the limit" (Dec 24 2026) is for bots that scripts/bot.py runs: they ask the HQ before a run and every
// minute of it, and stop themselves. A Claude Code session you are typing in can't be stopped from here.
const canStopAtLimit = (a) => a?.system === "Claude Code" && !inSession(a);
const stopsAtLimit = (a) => canStopAtLimit(a) && app.limitStops.has(a.id);
const LIMIT_KEEPS = "One phone alert the day it passes. The bot keeps running.";
const LIMIT_STOPS = "One phone alert the day it passes. Its run is ended within a minute or two, and it doesn't start again that day.";

function limitFact(a) {
  if (isSub(a)) return null;
  const own = app.limits[a.id];
  const lim = own ?? (app.defaultLimit || 0);
  const over = app.overLimit[a.id];
  const close = () => { Object.assign(limitEdit, { id: "", note: "", focus: false }); renderCard(); };
  if (limitEdit.id !== a.id) {
    return h("span", {},
      over ? h("b", { class: "warn" }, `Passed today at ${usd(over.spent)}. `) : null,
      lim ? `${usd(lim)} a day at API prices${own === undefined ? " (the default)" : ""}. ` : "None. ",
      lim && stopsAtLimit(a) ? "It stops there. " : null,
      h("button", { type: "button", class: "link inline", onclick: () => {
        Object.assign(limitEdit, { id: a.id, value: own === undefined ? "" : String(own), note: "", focus: true, stop: stopsAtLimit(a) });
        renderCard();
      } }, lim ? "Change" : "Set a limit"));
  }
  const input = h("input", {
    id: "limit-input", type: "text", inputmode: "decimal", autocomplete: "off", placeholder: "5.00", value: limitEdit.value,
    "aria-label": "Daily limit in US dollars",
    oninput: (e) => { limitEdit.value = e.target.value; },
    onfocus: () => { limitEdit.focus = true; },
    onblur: () => { limitEdit.focus = false; },
    onkeydown: (e) => { if (e.key === "Enter") saveLimit(a, limitEdit.value); else if (e.key === "Escape") close(); },
  });
  // the card is redrawn on every refresh: keep the cursor in the box while typing
  if (limitEdit.focus) requestAnimationFrame(() => {
    if (!input.isConnected) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
  return h("span", { class: "limit-edit" },
    h("span", { class: "limit-field" }, "$", input),
    h("button", { type: "button", class: "btn", disabled: limitEdit.busy, onclick: () => saveLimit(a, limitEdit.value) }, "Save"),
    own === undefined ? null : h("button", { type: "button", class: "btn", disabled: limitEdit.busy, onclick: () => saveLimit(a, null) }, "Remove limit"),
    h("button", { type: "button", class: "link inline", onclick: close }, "Cancel"),
    canStopAtLimit(a) ? h("label", { class: "limit-stop", title: "It asks the HQ before each run and every minute of one, and stops itself once it has passed the limit" },
      h("input", { type: "checkbox", checked: limitEdit.stop ? "" : null, disabled: limitEdit.busy ? "" : null,
        onchange: (e) => { limitEdit.stop = e.target.checked; limitEdit.note = ""; renderCard(); } }),
      "Stop it at the limit") : null,
    h("span", { class: "limit-note", role: "status" }, limitEdit.note || (canStopAtLimit(a) && limitEdit.stop ? LIMIT_STOPS : LIMIT_KEEPS)));
}

async function saveLimit(a, value) {
  if (limitEdit.busy) return;
  let v = value === null ? null : Number(String(value).replace(/[$,\s]/g, ""));
  if (v !== null && !(v >= 0.01 && v <= 10000)) {
    limitEdit.note = "Type a dollar amount, like 5 or 12.50.";
    renderCard();
    return;
  }
  Object.assign(limitEdit, { busy: true, note: "Saving\u2026" });
  renderCard();
  let error = "";
  if (!app.demo) {
    try {
      const res = await fetch(`/api/limits/${encodeURIComponent(a.id)}`, {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ daily_usd: v, ...(v !== null && canStopAtLimit(a) ? { stop: !!limitEdit.stop } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) error = "Log in to the HQ again, then save.";
      else if (!res.ok) error = data.error || `The HQ didn't answer (${res.status}). Try again in a moment.`;
      else v = data.limit;
    } catch {
      error = "Couldn't save it. Check your connection and try again.";
    }
  }
  limitEdit.busy = false;
  if (error) {
    limitEdit.note = error;
    renderCard();
    return;
  }
  app.limits = { ...app.limits };
  if (v === null) delete app.limits[a.id];
  else app.limits[a.id] = Math.round(v * 100) / 100;
  app.limitStops = new Set(app.limitStops);
  if (v !== null && canStopAtLimit(a) && limitEdit.stop) app.limitStops.add(a.id);
  else app.limitStops.delete(a.id); // no limit of its own: nothing of its own to stop at
  app.overLimit = { ...app.overLimit };
  delete app.overLimit[a.id]; // a new limit starts fresh today
  Object.assign(limitEdit, { id: "", note: "", focus: false });
  usageView.at = 0;
  render();
}

// ======================================================================
// Run now / Restart / Stop: the bot's "AgentHQ - <name>" scheduled task on your PC, through the same login
// and relay as the PowerShell panel. The PC helper (scripts/hq_shell.py) only touches those tasks.

const pcTasks = { list: [], at: 0, loading: false, busy: "", busyAction: "", armed: "", note: "", noteFor: "", off: false };

async function loadPcTasks(force = false) {
  if (app.demo || pcTasks.loading || pcTasks.off) return;
  if (!force && Date.now() - pcTasks.at < 20_000) return;
  pcTasks.loading = true;
  try {
    const res = await fetch("/api/tasks", { credentials: "same-origin", cache: "no-store" });
    if (res.status === 404) pcTasks.off = true; // PowerShell (and so Run now) is turned off on this HQ
    const data = await res.json().catch(() => ({}));
    pcTasks.list = data.ok && Array.isArray(data.tasks) ? data.tasks : [];
    pcTasks.at = Date.now();
  } catch {
    pcTasks.list = [];
  } finally {
    pcTasks.loading = false;
    renderCard();
  }
}

// a task can run desks with other names (the PC helper sends them as `bots`)
const taskFor = (a) => (app.demo ? demoTask(a) : pcTasks.list.find((t) => (Array.isArray(t.bots) ? t.bots : [t.bot]).includes(a.name))) || null;

function taskText(t) {
  const when = (iso) => new Date(iso).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
  const parts = [t.state === "Running" ? "Running now" : t.state === "Disabled" ? "Turned off in Task Scheduler" : "Not running"];
  if (t.last) parts.push(`last run ${when(t.last)}${t.result === 0 ? "" : t.result === 267009 ? " (still going)" : ` (code ${t.result})`}`);
  if (t.next) parts.push(`next ${when(t.next)}`);
  return parts.join(", ");
}

function taskButtons(a) {
  const t = taskFor(a);
  if (!t || !t.control) return [];
  const short = a.name;
  const out = [];
  const busy = (action) => pcTasks.busy === t.name && pcTasks.busyAction === action;
  if (t.state === "Running") {
    const armed = pcTasks.armed === t.name;
    out.push(h("button", {
      type: "button", class: "btn", "aria-busy": busy("restart") ? "true" : null,
      title: "Stop it and start it again, so it checks right now (and picks up any code changes)",
      onclick: () => taskAction("restart", t),
    }, busy("restart") ? "Restarting\u2026" : "Restart"));
    out.push(h("button", {
      type: "button", class: armed ? "btn danger" : "btn", "aria-busy": busy("stop") ? "true" : null,
      onclick: () => (armed ? taskAction("stop", t) : armTaskStop(t)),
    }, armed ? `Click again to stop ${short}` : "Stop"));
  } else if (t.state !== "Disabled") {
    out.push(h("button", {
      type: "button", class: "btn", "aria-busy": busy("run") ? "true" : null,
      onclick: () => taskAction("run", t),
    }, busy("run") ? "Starting\u2026" : "Run now"));
  }
  // the end of its log file on your PC (where a Python error's details go), secrets hidden
  out.push(h("button", { type: "button", class: stateOf(a) === "error" ? "btn btn-solid" : "btn",
    title: "The last lines of its log file on your PC", onclick: () => openLog(a, t) }, "Read log"));
  if (pcTasks.note && pcTasks.noteFor === t.name) out.push(h("span", { class: "task-note", role: "status" }, pcTasks.note));
  return out;
}

// Read log: shown in the report window, as plain text, newest at the bottom
async function openLog(a, t) {
  const dlg = $("report");
  reportView.agentId = null;
  $("report-title").textContent = `${a.name} log`;
  $("report-meta").textContent = "";
  $("report-pick-label").hidden = true;
  $("report-body").replaceChildren(h("p", { class: "report-note" }, "Reading the log on your PC\u2026"));
  if (!dlg.open) dlg.showModal();
  let data;
  if (app.demo) {
    data = { ok: true, note: "The last 4 lines of logs\\demo.log (simulated)",
      text: `=== ${new Date().toLocaleString()} starting ${a.name} ===\nChecking...\nTraceback (most recent call last):\n  ConnectionError: ESPN didn't answer` };
  } else {
    try {
      const res = await fetch("/api/tasks", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "log", name: t.name }),
      });
      data = await res.json().catch(() => ({}));
    } catch {
      data = { ok: false, error: "Can't reach the HQ. Check your connection." };
    }
  }
  if (!data.ok) {
    $("report-body").replaceChildren(h("p", { class: "report-note" }, data.error || "That didn't work."));
    return;
  }
  $("report-meta").textContent = data.note || "";
  const pre = h("pre", { class: "log-text" }, data.text || "");
  $("report-body").replaceChildren(pre);
  $("report-body").scrollTop = $("report-body").scrollHeight; // newest at the bottom
}

function armTaskStop(t) {
  pcTasks.armed = t.name;
  renderCard();
  setTimeout(() => { if (pcTasks.armed === t.name) { pcTasks.armed = ""; renderCard(); } }, 5000);
}

async function taskAction(action, t) {
  if (pcTasks.busy) return;
  pcTasks.busy = t.name;
  pcTasks.busyAction = action;
  pcTasks.armed = "";
  pcTasks.note = "";
  renderCard();
  if (app.demo) {
    demoTaskAction(action, t);
    pcTasks.busy = "";
    renderCard();
    return;
  }
  try {
    const res = await fetch("/api/tasks", {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, name: t.name }),
    });
    const data = await res.json().catch(() => ({}));
    if (Array.isArray(data.tasks)) pcTasks.list = data.tasks;
    pcTasks.note = data.ok ? data.note || "Done." : data.error || "That didn't work.";
  } catch {
    pcTasks.note = "Can't reach the HQ. Check your connection.";
  } finally {
    pcTasks.noteFor = t.name;
    pcTasks.busy = "";
    pcTasks.busyAction = "";
    pcTasks.at = Date.now();
    renderCard();
    setTimeout(() => loadPcTasks(true), 4000); // the bot's own check-in follows; refresh the task state too
  }
}

// Stop all (Menu, Dec 24 2026): shows what is running on your PC right now, and one press stops each of them, with the
// same Stop a card has. Nothing is turned off: each starts again at its next scheduled time, or with Run now.
const stopAll = { busy: false };
function stopAllRunning() {
  if (app.demo) return app.agents.filter((x) => !isSub(x)).map(demoTask).filter((t) => t && t.state === "Running" && t.control);
  return pcTasks.list.filter((t) => t && t.state === "Running" && t.control);
}
async function openStopAll() {
  const dlg = $("report");
  const body = $("report-body");
  reportView.agentId = null;
  $("report-title").textContent = "Stop all bots";
  $("report-meta").textContent = "";
  $("report-pick-label").hidden = true;
  const say = (...kids) => body.replaceChildren(...kids);
  say(h("p", { class: "report-note" }, "Asking your PC what is running\u2026"));
  if (!dlg.open) dlg.showModal();
  if (!app.demo) {
    try {
      const res = await fetch("/api/tasks", { credentials: "same-origin", cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || !Array.isArray(data.tasks)) {
        say(h("p", { class: "report-note" }, res.status === 401 ? "Log in to the HQ again first." : data.error || data.why || "Your PC didn't answer, so nothing can be stopped from here right now."));
        return;
      }
      pcTasks.list = data.tasks;
      pcTasks.at = Date.now();
    } catch {
      say(h("p", { class: "report-note" }, "Can't reach the HQ. Check your connection."));
      return;
    }
  }
  const running = stopAllRunning();
  if (!running.length) {
    say(h("p", { class: "report-note" }, "Nothing is running on your PC right now, so there is nothing to stop."));
    return;
  }
  const names = running.map((t) => t.bot || String(t.name).replace(/^AgentHQ - /, ""));
  const go = h("button", { type: "button", class: "btn danger", onclick: () => runStopAll(say) }, names.length === 1 ? `Stop ${names[0]}` : `Stop all ${names.length}`);
  say(h("div", { class: "stop-all" },
    h("p", {}, `Running on your PC right now: ${names.length === 1 ? "1 bot" : `${names.length} bots`}.`),
    h("ul", {}, names.map((n) => h("li", {}, n))),
    h("p", { class: "report-note" }, "Each one is stopped where it is, as Stop on its card does. Nothing is turned off: a bot on a schedule starts again at its next time, and one that starts when you sign in stays stopped until you sign in again or press Run now on its card. The PowerShell helper keeps running."),
    h("div", { class: "actions" }, go, h("button", { type: "button", class: "btn", onclick: () => dlg.close() }, "Cancel"))));
}
async function runStopAll(say) {
  if (stopAll.busy) return;
  stopAll.busy = true;
  say(h("p", { class: "report-note" }, "Stopping them\u2026"));
  let note;
  if (app.demo) {
    const running = stopAllRunning();
    for (const t of running) t.state = "Ready";
    note = `Stopped ${running.length} (simulated).`;
  } else {
    try {
      const res = await fetch("/api/tasks", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "stopall" }) });
      const data = await res.json().catch(() => ({}));
      if (Array.isArray(data.tasks)) pcTasks.list = data.tasks;
      note = data.note || data.error || (res.status === 401 ? "Log in to the HQ again first." : "That didn't work, so check each bot's card.");
    } catch {
      note = "Can't reach the HQ, so it isn't known what was stopped. Check each bot's card.";
    }
  }
  stopAll.busy = false;
  pcTasks.at = Date.now();
  say(h("p", { class: "stop-all-done", role: "status" }, note));
  renderCard();
  if (!app.demo) setTimeout(() => loadPcTasks(true), 4000);
}

// the simulation's pretend tasks
const demoTasks = new Map();
function demoTask(a) {
  if (isSub(a) || a.system === "Claude Code" && a.name !== "Job Hunter") return null;
  if (!demoTasks.has(a.name)) {
    demoTasks.set(a.name, { name: `AgentHQ - ${a.name}`, bot: a.name, bots: [a.name], state: a.status === "working" ? "Running" : "Ready",
      last: new Date(Date.now() - 3600_000 * 5).toISOString(), result: 0,
      next: a.name === "Job Hunter" ? new Date(Date.now() + 20 * 3600_000).toISOString() : "", control: true });
  }
  return demoTasks.get(a.name);
}
function demoTaskAction(action, t) {
  t.state = action === "stop" ? "Ready" : "Running";
  if (action !== "stop") t.last = new Date().toISOString();
  pcTasks.note = { run: "Started (simulated).", restart: "Restarted (simulated).", stop: "Stopped (simulated)." }[action];
  pcTasks.noteFor = t.name;
}

function seeInOffice(id) {
  setView("3d");
  window.scrollTo(0, 0);
  requestAnimationFrame(() => focusOn(id));
}

// ======================================================================
// Reports: a bot's full report, read in the HQ. Bots upload them (scripts/bot.py, or
// `python scripts/agent_hq.py report "<bot>" <file.md>`); the office keeps each bot's last 10.

const DEMO_REPORT = {
  id: 1,
  title: "Job Hunter, simulated run",
  ts: Date.now() - 6 * 60_000,
  body: `# Job Hunter, simulated run

## New job matches

I found **6 new postings**: 2 high, 3 medium and 1 low match. All of them are saved in \`job_scraper/seen_jobs.json\`.

| # | Fit | Title | Company | Location | Link |
|---|-----|-------|---------|----------|------|
| 1 | High | Security Engineering Intern | Example Corp | Remote | [Link](https://example.com/jobs/1) |
| 2 | High | AI Software Engineer Intern | Sample Labs | Remote (US) | [Link](https://example.com/jobs/2) |
| 3 | Medium | Data Engineering Intern | Demo Health | Nashville, TN | [Link](https://example.com/jobs/3) |

### Highlights
1. **Example Corp:**
   - Detection engineering with Python automation. Pay is $40/hr.
   - The gap is SIEM experience.
2. **Sample Labs:**
   - Agents and tool calling, which matches your projects.

> This is simulated work for the preview. Real reports come from your bots.
`,
};

const reportView = { agentId: null };

async function getJson(url) {
  const res = await fetch(url, { credentials: "same-origin", cache: "no-store" });
  if (res.status === 401) throw new Error("Log in to the HQ again to read reports.");
  if (res.status === 404) throw new Error("That report is gone. The HQ keeps each bot's last 10.");
  if (!res.ok) throw new Error(`The HQ didn't answer (${res.status}). Try again in a moment.`);
  return res.json();
}

async function openReport(agentId, id) {
  const a = app.agents.find((x) => x.id === agentId);
  const dlg = $("report");
  reportView.agentId = agentId;
  $("report-title").textContent = a ? `${a.name} report` : "Report";
  $("report-meta").textContent = "";
  $("report-body").replaceChildren(h("p", { class: "report-note" }, "Loading the report…"));
  if (!dlg.open) dlg.showModal();
  if (app.demo) { showReport(DEMO_REPORT, [DEMO_REPORT]); return; }
  try {
    const [one, list] = await Promise.all([getJson(`/api/report/${id}`), getJson(`/api/reports/${encodeURIComponent(agentId)}`)]);
    if (reportView.agentId === agentId) showReport(one, list.reports || []);
  } catch (err) {
    $("report-body").replaceChildren(h("p", { class: "report-note" }, err.message));
  }
}

function showReport(r, list) {
  const when = (ts) => new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  $("report-meta").replaceChildren(r.title, " · ", live(r.ts, { after: " ago" }), ` (${when(r.ts)})`);
  const pick = $("report-pick");
  pick.replaceChildren(...list.map((x) => h("option", { value: String(x.id), selected: x.id === r.id ? "" : null }, `${when(x.ts)}: ${x.title}`)));
  $("report-pick-label").hidden = list.length < 2;
  // the report's own "# Title" line repeats the header
  const body = String(r.body || "").replace(/^\s*#\s+(.+)\n/, (line, t) => (t.trim() === r.title.trim() ? "" : line));
  const out = $("report-body");
  out.replaceChildren(...renderMarkdown(body));
  out.scrollTop = 0;
}

$("report-pick").addEventListener("change", (e) => openReport(reportView.agentId, Number(e.target.value)));
$("report-close").addEventListener("click", () => $("report").close());
$("report").addEventListener("click", (e) => { if (e.target === $("report")) $("report").close(); }); // the dimmed area outside
$("report").addEventListener("close", () => { reportView.agentId = null; });

// Markdown for reports. Builds DOM nodes (never innerHTML); only http(s) links become links.
function renderMarkdown(src) {
  const lines = String(src).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  const isItem = (l) => /^\s*([-*+]|\d+[.)])\s+/.test(l);
  const isRule = (l) => /^\s*([-*_])(\s*\1){2,}\s*$/.test(l);
  const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l || "");
  const startsBlock = (l, next) => /^(#{1,6}\s|```|>)/.test(l) || isItem(l) || isRule(l) || (l.includes("|") && isTableSep(next));
  const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if (!line.trim()) { i++; continue; }
    if (/^```/.test(line)) {
      const code = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]);
      i++;
      out.push(h("pre", {}, h("code", {}, code.join("\n"))));
    } else if ((m = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      out.push(h(`h${Math.min(6, m[1].length + 2)}`, {}, mdInline(m[2])));
      i++;
    } else if (isRule(line)) {
      out.push(h("hr"));
      i++;
    } else if (line.includes("|") && isTableSep(lines[i + 1])) {
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) rows.push(cells(lines[i]));
      out.push(h("div", { class: "md-table", tabindex: "0", role: "region", "aria-label": "Table" },
        h("table", {},
          h("thead", {}, h("tr", {}, head.map((c) => h("th", { scope: "col" }, mdInline(c))))),
          h("tbody", {}, rows.map((r) => h("tr", {}, head.map((_, k) => h("td", {}, mdInline(r[k] ?? "")))))))));
    } else if (/^>/.test(line)) {
      const quote = [];
      for (; i < lines.length && /^>/.test(lines[i]); i++) quote.push(lines[i].replace(/^>\s?/, ""));
      out.push(h("blockquote", {}, renderMarkdown(quote.join("\n"))));
    } else if (isItem(line)) {
      const [list, next] = mdList(lines, i, isItem);
      out.push(list);
      i = next;
    } else {
      const para = [line.trim()];
      for (i++; i < lines.length && lines[i].trim() && !startsBlock(lines[i], lines[i + 1]); i++) para.push(lines[i].trim());
      out.push(h("p", {}, mdInline(para.join(" "))));
    }
  }
  return out;
}

function mdList(lines, i, isItem) {
  const indent = (l) => l.match(/^\s*/)[0].replace(/\t/g, "    ").length;
  const base = indent(lines[i]);
  const first = lines[i].match(/^\s*(\d+)[.)]\s/);
  const items = [];
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) {
      const next = lines[i + 1] || "";
      if (next.trim() && (indent(next) > base || (isItem(next) && indent(next) === base))) { i++; continue; }
      break;
    }
    const ind = indent(l);
    const m = l.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (m && ind <= base + 1 && ind >= base) { items.push({ text: [m[1]], kids: [] }); i++; continue; }
    if (ind > base && items.length) {
      if (m) { const [sub, next] = mdList(lines, i, isItem); items.at(-1).kids.push(sub); i = next; continue; }
      items.at(-1).text.push(l.trim());
      i++;
      continue;
    }
    break;
  }
  const tag = first ? "ol" : "ul";
  return [h(tag, { start: first && first[1] !== "1" ? first[1] : null }, items.map((it) => h("li", {}, mdInline(it.text.join(" ")), it.kids))), i];
}

function mdInline(text) {
  const out = [];
  const re = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(\s*([^)\s]+)\s*\)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*\]])|(?<![\w*])[*_]([^*_\s](?:[^*_]*[^*_\s])?)[*_](?![\w*])/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] != null) out.push(h("code", {}, m[1]));
    else if (m[2] != null) out.push(h("strong", {}, mdInline(m[2])));
    else if (m[3] != null) out.push(mdLink(m[4], mdInline(m[3])));
    else if (m[5] != null) out.push(mdLink(m[5], m[5]));
    else out.push(h("em", {}, mdInline(m[6])));
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function mdLink(url, label) {
  return /^https?:\/\//i.test(url) ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, label) : h("span", {}, label);
}

// ======================================================================
// Phone alerts (Web Push). The server side is in src/index.js; public/sw.js shows them.

const push = { state: "checking", note: "", busy: false, looking: false };
const isiOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const installed = window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;

async function checkPush() {
  if (push.looking) return;
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    push.state = isiOS && !installed ? "needs-app" : "unsupported";
    return;
  }
  if (Notification.permission === "denied") { push.state = "blocked"; return; }
  push.looking = true;
  try {
    const { key } = await getJson("/api/push/key");
    if (!key) { push.state = "no-keys"; return; }
    push.key = key;
    loadQuiet();
    const reg = await navigator.serviceWorker.getRegistration("/");
    const sub = await reg?.pushManager.getSubscription();
    push.state = sub ? "on" : "off";
  } catch {
    push.state = "checking"; // not logged in yet: tried again after the next refresh
  } finally {
    push.looking = false;
  }
}

function keyBytes(b64) {
  const s = b64.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(s + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

async function pushPost(path, body) {
  const res = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The HQ said ${res.status}.`);
  return data;
}

async function pushAction(kind) {
  if (push.busy) return;
  push.busy = true;
  push.note = "";
  renderCheckup();
  try {
    if (kind === "on") {
      if ((await Notification.requestPermission()) !== "granted") {
        push.state = Notification.permission === "denied" ? "blocked" : "off";
        push.note = "Alerts need notification permission. Press the button again and choose Allow.";
        return;
      }
      const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(push.key) }));
      await pushPost("/api/push/subscribe", sub.toJSON());
      push.state = "on";
      push.note = "Phone alerts are on. Press Send a test to check.";
    } else if (kind === "test") {
      const { sent } = await pushPost("/api/push/test");
      push.note = sent ? "Test sent. It should arrive in a few seconds." : "No device took the test. Turn alerts off and on again.";
    } else if (kind === "off") {
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        await pushPost("/api/push/unsubscribe", { endpoint: sub.endpoint });
        await sub.unsubscribe();
      }
      push.state = "off";
      push.note = "Phone alerts are off on this device.";
    }
  } catch (err) {
    push.note = err.message || "That didn't work. Try again.";
  } finally {
    push.busy = false;
    renderCheckup();
  }
}

const PUSH_TEXT = {
  checking: "Checking whether this device can get alerts…",
  demo: "Phone alerts work with your real bots, not the simulation.",
  "needs-app": "On iPhone, add the HQ to your Home Screen first (Share, then Add to Home Screen), open it from there, and turn alerts on.",
  unsupported: "This browser can't get alerts. Try Chrome on Android, or the HQ added to your iPhone's Home Screen.",
  blocked: "Notifications are blocked for the HQ. Allow them in this browser's site settings, then reload.",
  "no-keys": "Alerts aren't set up on the server yet. On your PC, run scripts\\new-push-keys.ps1.",
  off: "Get a notification when a bot is waiting on you or stops with an error.",
  on: "This device gets a notification when a bot is waiting on you or stops with an error.",
};

// rebuilt only when something in it changes, so a refresh never steals focus from its buttons
let pushDrawn = "";
function renderPushBox() {
  const key = JSON.stringify([push.state, push.note, push.busy, app.demo, quiet]);
  if (key === pushDrawn) return;
  pushDrawn = key;
  const had = $("push-slot").contains(document.activeElement) ? document.activeElement.textContent : null;
  $("push-slot").replaceChildren(pushBox());
  if (had) [...$("push-slot").querySelectorAll("button")].find((b) => b.textContent === had)?.focus();
}

function pushBox() {
  const btn = (label, kind, solid) => h("button", { type: "button", class: solid ? "btn btn-solid" : "btn", "aria-disabled": push.busy ? "true" : null, onclick: () => pushAction(kind) }, label);
  return h("section", { class: "push-box", "aria-labelledby": "push-title" },
    h("h3", { id: "push-title" }, h("span", { class: "dot", color: push.state === "on" ? STATES.working.hex : STATES.idle.hex }), "Phone alerts", push.state === "on" ? h("span", { class: "on-tag" }, "On") : null),
    h("p", {}, PUSH_TEXT[app.demo ? "demo" : push.state] || ""),
    app.demo ? null : push.state === "off" ? h("div", { class: "actions" }, btn("Turn on phone alerts", "on", true)) : null,
    !app.demo && push.state === "on" ? h("div", { class: "actions" }, btn("Send a test", "test", true), btn("Turn off", "off")) : null,
    push.note ? h("p", { class: "push-note", role: "status" }, push.note) : null,
    !app.demo && quiet.loaded && (push.state === "on" || push.state === "off") ? quietRow() : null);
}

// ======================================================================
// Quiet hours (GET/POST /api/quiet): alerts in those hours wait, then come as one message when they end.
// The morning summary still comes. The Worker decides, in HQ_TZ, so it's the same for every phone.

const quiet = { loaded: false, on: true, from: 23, to: 7, now: false, busy: false, note: "" };
const hourText = (hr) => new Date(2000, 0, 1, hr).toLocaleTimeString([], { hour: "numeric" });

async function loadQuiet() {
  try {
    const q = await getJson("/api/quiet");
    Object.assign(quiet, { loaded: true, on: !!q.on, from: q.from, to: q.to, now: !!q.now });
  } catch { /* the box simply leaves the row out */ }
  renderCheckup();
}

async function saveQuiet(change) {
  if (quiet.busy) return;
  const next = { on: quiet.on, from: quiet.from, to: quiet.to, ...change };
  Object.assign(quiet, { busy: true, note: "" });
  renderCheckup();
  try {
    const q = await pushPost("/api/quiet", next);
    Object.assign(quiet, { on: !!q.on, from: q.from, to: q.to, now: !!q.now, note: "Saved." });
  } catch (err) {
    quiet.note = err.message || "That didn't save. Try again.";
  } finally {
    quiet.busy = false;
    renderCheckup();
  }
}

function quietRow() {
  const hours = (pick, label, key) => h("select", {
    "aria-label": label, disabled: !quiet.on || quiet.busy || undefined,
    onchange: (e) => saveQuiet({ [key]: Number(e.target.value) }),
  }, Array.from({ length: 24 }, (_, hr) => h("option", { value: hr, selected: hr === pick || undefined }, hourText(hr))));
  const same = quiet.from === quiet.to;
  return h("div", { class: "quiet" },
    h("div", { class: "quiet-set" },
      h("label", { class: "quiet-on" },
        h("input", { type: "checkbox", checked: quiet.on || undefined, disabled: quiet.busy || undefined, onchange: (e) => saveQuiet({ on: e.target.checked }) }),
        "Quiet hours"),
      hours(quiet.from, "Quiet hours start", "from"), h("span", {}, "to"), hours(quiet.to, "Quiet hours end", "to")),
    h("p", {}, !quiet.on || same ? "Alerts come any time."
      : `Alerts from ${hourText(quiet.from)} to ${hourText(quiet.to)} wait, then come as one message about anything that still needs you. The morning summary still comes.${quiet.now ? " Quiet now." : ""}`),
    quiet.note ? h("p", { class: "push-note", role: "status" }, quiet.note) : null);
}

checkPush().then(() => renderCheckup());

// ======================================================================
// Morning summary (GET /api/summary): what needs you, missed runs, what ran, new reports.
// Opens from the Inbox tab and from the 8:30 AM phone alert (?summary=1).

async function openSummary() {
  const dlg = $("report");
  reportView.agentId = null;
  $("report-title").textContent = "Morning summary";
  $("report-meta").textContent = "";
  $("report-pick-label").hidden = true;
  $("report-body").replaceChildren(h("p", { class: "report-note" }, "Putting the summary together\u2026"));
  if (!dlg.open) dlg.showModal();
  let sum;
  try {
    sum = app.demo ? demoSummary() : await getJson("/api/summary");
  } catch (err) {
    $("report-body").replaceChildren(h("p", { class: "report-note" }, err.message.replace("read reports", "read the summary")));
    return;
  }
  $("report-meta").textContent = sum.day;
  const when = (ts) => new Date(ts).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
  const body = [h("p", { class: "summary-headline" }, h("b", {}, `${sum.headline}.`))];
  for (const sec of sum.sections) {
    body.push(h("h3", {}, sec.heading));
    if (sec.heading === "New reports") {
      body.push(h("ul", { class: "summary-reports" }, sum.reports.map((r) => h("li", {},
        h("button", { type: "button", class: "btn", onclick: () => openReport(r.agentId, r.id) },
          h("span", {}, h("b", {}, r.name), `: ${r.title}`), h("time", {}, when(r.ts)))))));
    } else body.push(...renderMarkdown(sec.lines.join("\n")));
  }
  const note = h("span", { role: "status" });
  const send = h("button", { type: "button", class: "btn", onclick: async () => {
    if (app.demo) { note.textContent = "Simulated: nothing was sent."; return; }
    send.setAttribute("aria-disabled", "true");
    note.textContent = "Sending\u2026";
    try {
      const res = await fetch("/api/summary/send", { method: "POST", credentials: "same-origin" });
      const data = await res.json().catch(() => ({}));
      note.textContent = data.ok ? (data.sent ? "Sent to your phone." : "No phone has alerts turned on. Turn them on in the Inbox.") : data.error || "That didn't work.";
    } catch {
      note.textContent = "Can't reach the HQ. Check your connection.";
    } finally {
      send.removeAttribute("aria-disabled");
    }
  } }, "Send to my phone now");
  body.push(h("div", { class: "summary-send" }, send, note));
  $("report-body").replaceChildren(...body);
  $("report-body").scrollTop = 0;
}
$("summary-btn").addEventListener("click", openSummary);

// the simulation's summary, built the same way as the Worker's
function demoSummary() {
  const now = Date.now();
  const bots = app.agents.filter((a) => !isSub(a));
  const line = (a, text) => `- **${a.name}** ${text}${a.message ? `: ${a.message}` : ""}`;
  const needs = bots.filter((a) => ["needs_approval", "error"].includes(stateOf(a)))
    .map((a) => line(a, stateOf(a) === "error" ? "stopped with an error" : "is waiting on you"));
  // several at once is one event (the PC was off, usually): one line, as the Worker's summary has it
  const missedBots = bots.filter((a) => missedRun(a, now));
  const missed = missedBots.length > 2
    ? [`- **${missedBots.length} bots missed a run** since ${runTime(Math.min(...missedBots.map((a) => missedRun(a, now))))}: ${missedBots.map((a) => a.name).join(", ")}. They catch up the next time you log on.`]
    : missedBots.map((a) => `- **${a.name}** missed its ${runTime(missedRun(a, now))} run. It catches up the next time you log on.`);
  const empty = bots.filter((a) => noOutput(a, now)).map((a) => { const n = noOutput(a, now); return `- **${a.name}** has made no ${n.what} in ${n.days} days while checking in. Something upstream is probably blocking it.`; });
  const ran = bots.filter((a) => app.events.some((e) => e.agentId === a.id && e.status === "answered"))
    .map((a) => `- **${a.name}**: finished ${app.events.filter((e) => e.agentId === a.id && e.status === "answered").length === 1 ? "once" : `${app.events.filter((e) => e.agentId === a.id && e.status === "answered").length} times`}. Latest: ${a.message || "no message"}`);
  const sections = [];
  if (needs.length) sections.push({ heading: "Needs you", lines: needs });
  if (missed.length) sections.push({ heading: "Missed runs", lines: missed });
  if (empty.length) sections.push({ heading: "Running but producing nothing", lines: empty });
  sections.push({ heading: "Since yesterday evening", lines: ran.length ? ran : ["- No bot finished a run."] });
  const reports = bots.filter((a) => a.detail?.lastReport?.id).map((a) => ({ id: a.detail.lastReport.id, agentId: a.id, name: a.name, title: a.detail.lastReport.title, ts: a.updatedAt }));
  if (reports.length) sections.push({ heading: "New reports", lines: [] });
  const headline = needs.length || missed.length || empty.length
    ? [needs.length ? `${needs.length} need${needs.length === 1 ? "s" : ""} you` : "", missed.length ? `${missedBots.length} missed run${missedBots.length === 1 ? "" : "s"}` : "",
      empty.length ? `${empty.length} producing nothing` : ""].filter(Boolean).join(", ")
    : `All quiet: ${bots.length} bot${bots.length === 1 ? "" : "s"} healthy`;
  return { day: new Date(now).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }) + " (simulated)", headline, sections, reports };
}

// Opening the HQ from an alert (?agent=<id>) flies to that bot; ?summary=1 opens the morning summary.
let pendingAgent = new URLSearchParams(location.search).get("agent");
let pendingSummary = new URLSearchParams(location.search).has("summary");
let pendingTab = new URLSearchParams(location.search).get("tab"); // ?tab=checkup, from the after-quiet-hours alert
function openPendingAgent() {
  if (pendingTab && $("login").hidden) {
    const tab = $(`tab-${pendingTab}`);
    pendingTab = null;
    const url = new URL(location.href);
    url.searchParams.delete("tab");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    if (tab?.getAttribute("role") === "tab") tab.click();
  }
  if (pendingSummary && $("login").hidden) {
    pendingSummary = false;
    const url = new URL(location.href);
    url.searchParams.delete("summary");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    openSummary();
  }
  if (!pendingAgent || !app.agents.length) return;
  const id = pendingAgent;
  pendingAgent = null;
  const url = new URL(location.href);
  url.searchParams.delete("agent");
  history.replaceState(null, "", url.pathname + url.search + url.hash);
  if (app.agents.some((a) => a.id === id)) select(id, app.view === "3d", true);
}
navigator.serviceWorker?.addEventListener("message", (e) => {
  if (e.data?.type !== "open-agent") return;
  if (String(e.data.url).startsWith("/approve.html")) { location.assign(e.data.url); return; } // the approval page
  const params = new URL(e.data.url, location.origin).searchParams;
  pendingAgent = params.get("agent");
  pendingSummary = params.has("summary");
  pendingTab = params.get("tab");
  openPendingAgent();
});

// ======================================================================
// Terminal: a live feed of one agent's steps (GET /api/log/:id every 2 s while it is open)
// ======================================================================

const TERM_POLL_MS = 2000;
const TERM_MAX_ROWS = 800;
const TERM_ICON = { prompt: "\u203a", say: "", tool: "\u25cf", fail: "\u2717", ask: "?", todo: "\u2630", stop: "\u25a0", error: "\u2717", start: "\u25b6", sub: "\u21b3", end: "\u25a0", note: "\u00b7" };
const TERM_TEXT = { prompt: "New prompt (its text isn't stored)", stop: "Done, waiting for you", end: "Session ended", fail: "Failed" };
const term = { id: null, last: 0, lastTs: 0, timer: null, loading: false, loaded: false, failed: false, follow: true, big: false, tools: [], lastSay: null, demoStep: 0, demoRef: "" };
const termBody = $("term-body");
const termAgent = () => app.agents.find((x) => x.id === term.id);

function openTerminal(id) {
  $("shell").hidden = true; // PowerShell keeps running behind it; the PowerShell button brings it back
  if (term.id !== id) {
    Object.assign(term, { id, last: 0, lastTs: 0, loaded: false, failed: false, follow: true, tools: [], lastSay: null, history: false, demoStep: 0, demoRef: "" });
    termBody.replaceChildren();
  }
  $("term").hidden = false;
  foldTerminal(false);
  document.body.classList.add("term-open");
  renderTermHead();
  renderTermFoot();
  renderFollow();
  renderCard();
  pollTerminal();
  clearInterval(term.timer);
  term.timer = setInterval(pollTerminal, TERM_POLL_MS);
}

function closeTerminal() {
  clearInterval(term.timer);
  Object.assign(term, { id: null, timer: null });
  $("term").hidden = true;
  if ($("shell").hidden) document.body.classList.remove("term-open");
  renderCard();
}

async function pollTerminal() {
  if (!term.id || document.hidden || term.loading) return;
  if (app.demo) { demoTerminal(); return; }
  const id = term.id;
  term.loading = true;
  try {
    const res = await fetch(`/api/log/${encodeURIComponent(id)}${term.last ? `?after=${term.last}` : ""}`, { credentials: "same-origin", cache: "no-store" });
    if (res.status === 401) { showLogin(); return; }
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if (id !== term.id) return; // switched to another agent while waiting
    term.failed = false;
    term.loaded = true;
    if (!term.last && !(data.lines || []).length) showHistory();
    addTermLines(data.lines || []);
  } catch {
    if (id === term.id) term.failed = true;
  } finally {
    term.loading = false;
    renderTermFoot();
  }
}

function addTermLines(lines) {
  if (!lines.length) return;
  for (const l of lines) {
    term.last = Math.max(term.last, Number(l.id) || 0);
    term.lastTs = Math.max(term.lastTs, Number(l.ts) || 0);
    // a tool's result goes on the tool's own line
    if (l.k === "ok" || l.k === "fail") {
      const row = takeTool(l.ref);
      if (row) { setResult(row, l); continue; }
      if (l.k === "ok") continue;
    }
    // Claude writes a message a few lines at a time: keep them in one block
    if (l.k === "say" && l.ref && term.lastSay && term.lastSay.ref === l.ref) {
      term.lastSay.text.textContent += `\n${l.t}`;
      continue;
    }
    if (["prompt", "stop", "end", "error"].includes(l.k)) term.tools = []; // the turn is over: nothing is still running
    const row = termRow(l);
    termBody.append(row);
    term.lastSay = l.k === "say" ? { ref: l.ref, text: row.querySelector(".tx") } : null;
    if (l.k === "tool") term.tools = [...term.tools, { ref: l.ref || "", row }].slice(-50);
  }
  while (termBody.childElementCount > TERM_MAX_ROWS) termBody.firstElementChild.remove();
  markRunning();
  renderTermHead();
  if (term.follow) termBody.scrollTop = termBody.scrollHeight;
  renderFollow();
}

// Nothing recorded yet: show the agent's recent status updates so the terminal isn't blank
const STEP_KIND = { working: "say", needs_approval: "ask", answered: "stop", error: "error", idle: "end", no_update: "note" };
function showHistory() {
  if (term.history) return;
  const steps = Array.isArray(termAgent()?.detail?.steps) ? [...termAgent().detail.steps].reverse() : [];
  if (!steps.length) return;
  term.history = true;
  termBody.append(h("p", { class: "term-history" }, "Earlier status updates"));
  for (const x of steps) termBody.append(termRow({ ts: x.t, k: STEP_KIND[x.s] ?? "say", t: x.m || STATES[x.s]?.label || "" }));
  term.lastTs = Math.max(term.lastTs, ...steps.map((x) => Number(x.t) || 0));
  termBody.append(h("p", { class: "term-history" }, "New lines appear below as this agent works"));
  renderTermHead();
  if (term.follow) termBody.scrollTop = termBody.scrollHeight;
}

// the tool line waiting for this result (by tool id, or the newest one if the agent sends no ids)
function takeTool(ref) {
  for (let i = term.tools.length - 1; i >= 0; i--) {
    if (!ref || !term.tools[i].ref || term.tools[i].ref === ref) return term.tools.splice(i, 1)[0].row;
  }
  return null;
}

function setResult(row, l) {
  row.classList.remove("running");
  row.classList.add(l.k === "ok" ? "done" : "failed");
  row.querySelector(".res").textContent = l.k === "ok" ? `\u2713${l.t ? ` ${l.t}` : ""}` : "\u2717 failed";
  if (l.k === "fail" && l.t) row.querySelector(".body").append(h("pre", { class: "err" }, l.t));
}

// the newest unfinished tool line shows "running" while the agent works
function markRunning() {
  for (const row of termBody.querySelectorAll(".ln.running")) row.classList.remove("running");
  const a = termAgent();
  const last = term.tools.at(-1);
  if (last && (!a || stateOf(a) === "working")) last.row.classList.add("running");
}

function termRow(l) {
  const kind = l.k in TERM_ICON ? l.k : "note";
  const at = new Date(Number(l.ts) || Date.now());
  let body;
  if (kind === "tool") {
    const i = l.t.indexOf(": ");
    body = [h("span", { class: "tn" }, i > 0 ? l.t.slice(0, i) : l.t), i > 0 ? h("span", { class: "tt" }, ` ${l.t.slice(i + 2)}`) : null, h("span", { class: "res" })];
  } else if (kind === "todo") {
    body = h("ul", { class: "todos" }, String(l.t).split("\n").map((x) => {
      const m = x.match(/^\[(.)\] (.*)$/);
      return h("li", { class: m?.[1] === "x" ? "done" : m?.[1] === ">" ? "now" : "todo" }, m ? m[2] : x);
    }));
  } else if (kind === "sub" && l.ref) {
    body = h("button", { type: "button", class: "tx sublink", title: "Open this subagent's terminal", onclick: () => openTerminal(l.ref) }, l.t);
  } else {
    const text = kind === "ask" && !/^(needs|wants|waiting)\b/i.test(l.t) ? `Waiting on you: ${l.t}` : l.t || TERM_TEXT[kind] || "";
    body = h("span", { class: "tx" }, text);
  }
  return h("div", { class: `ln k-${kind}` },
    h("time", { class: "tm", datetime: at.toISOString() }, at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })),
    h("span", { class: "ic", "aria-hidden": "true" }, TERM_ICON[kind]),
    h("div", { class: "body" }, body));
}

function renderTermHead() {
  if (!term.id) return;
  const a = termAgent();
  const st = STATES[a ? stateOf(a) : "idle"];
  $("term-title").replaceChildren(h("span", { class: "dot", color: st.hex }), a ? a.name : "Agent that left the office");
  const url = liveUrl(a);
  $("term-live").hidden = !url;
  if (url) $("term-live").href = url;
  $("term-state").replaceChildren(...[
    a ? h("b", { color: st.hex }, st.label) : null,
    term.lastTs ? live(term.lastTs, { before: "last line ", after: " ago" }) : null,
  ].filter(Boolean));
}

function renderTermFoot() {
  if (!term.id) return;
  const a = termAgent();
  let text = "";
  if (term.failed) text = "Can't reach the server. Retrying every 2 seconds.";
  else if (term.loaded && !termBody.childElementCount) {
    text = a && a.system === "Claude Code" && a.detail?.folder
      ? "Nothing yet. Steps show up here as this session works. If a busy session stays empty, run  python scripts\\install_claude_hooks.py  on your PC and restart the session."
      : "Nothing yet. Steps show up here while this agent runs.";
  }
  $("term-foot").textContent = text;
  $("term-foot").hidden = !text;
}

function renderFollow() { $("term-latest").hidden = term.follow || !term.id; }

termBody.addEventListener("scroll", () => {
  const atEnd = termBody.scrollTop + termBody.clientHeight >= termBody.scrollHeight - 24;
  if (atEnd !== term.follow) { term.follow = atEnd; renderFollow(); }
});
$("term-latest").addEventListener("click", () => {
  term.follow = true;
  termBody.scrollTop = termBody.scrollHeight;
  renderFollow();
});
$("term-close").addEventListener("click", closeTerminal);
// Fold: the terminal shrinks to its title bar so the office shows; click again to open it
function foldTerminal(folded) {
  $("term").classList.toggle("folded", folded);
  $("term-fold").setAttribute("aria-pressed", String(folded));
  $("term-fold").textContent = folded ? "Open" : "Fold";
}
$("term-fold").addEventListener("click", () => foldTerminal(!$("term").classList.contains("folded")));
$("term-ps").addEventListener("click", () => openShell(termAgent()?.detail?.folder || ""));
$("term-size").addEventListener("click", () => {
  term.big = !term.big;
  $("term").classList.toggle("big", term.big);
  $("term-size").textContent = term.big ? "Shorter" : "Taller";
  $("term-size").setAttribute("aria-pressed", String(term.big));
  if (term.follow) termBody.scrollTop = termBody.scrollHeight;
});

// ======================================================================
// PowerShell: a real shell on your PC (scripts/hq_shell.py) through the relay in src/shell.js.
// Opening one needs your Cloudflare Access login and the viewer password (checked by the Worker).
// ======================================================================

// served from the HQ itself (scripts/vendor_libs.py): the page that opens PowerShell runs no other site's code
const XTERM = "/vendor/@xterm/xterm@6.0.0";
const XTERM_FIT = "/vendor/@xterm/addon-fit@0.11.0/lib/addon-fit.mjs";
const shell = { ws: null, term: null, fit: null, lib: null, opened: false, ended: false, live: false, cwd: "", big: false, ping: null };

async function loadXterm() {
  if (shell.lib) return shell.lib;
  if (!document.querySelector("link[data-xterm]")) document.head.append(h("link", { rel: "stylesheet", href: `${XTERM}/css/xterm.css`, "data-xterm": "1" }));
  const [{ Terminal }, { FitAddon }] = await Promise.all([import(`${XTERM}/lib/xterm.mjs`), import(XTERM_FIT)]);
  shell.lib = { Terminal, FitAddon };
  return shell.lib;
}

function shellState(text, st = "idle") {
  $("shell-state").textContent = text;
  $("shell-dot").style.setProperty("--c", STATES[st].hex);
}
function shellNote(text) {
  const t = text || shell.warn || ""; // the security warning stays up whenever nothing else is said
  $("shell-foot").textContent = t;
  $("shell-foot").hidden = !t;
}
const showNewShell = (on) => { $("shell-new").hidden = !on; };
function shellSend(msg) {
  if (shell.ws && shell.ws.readyState === 1 && (shell.opened || msg.t === "open")) shell.ws.send(JSON.stringify(msg));
}
// PowerShell's own quoting, so a folder name can't run anything
const psQuote = (path) => `'${String(path).replace(/[\r\n]/g, "").replace(/'/g, "''")}'`;

async function openShell(cwd = "") {
  if (term.id) closeTerminal();
  $("shell").hidden = false;
  document.body.classList.add("term-open");
  if (app.demo) {
    shellState("Not available here");
    shellNote("PowerShell runs on your real HQ with scripts\\hq_shell.py running on your PC. It isn't part of Simulate work or the preview.");
    return;
  }
  if (shell.ws && shell.ws.readyState <= 1) {
    // already running: just go to that folder
    if (cwd && shell.opened) shellSend({ t: "in", d: `Set-Location -LiteralPath ${psQuote(cwd)}\r` });
    shell.term?.focus();
    return;
  }
  shell.cwd = cwd;
  await startShell();
}

async function startShell() {
  showNewShell(false);
  shellState("Checking your login");
  shellNote("");
  let status;
  try {
    const res = await fetch("/api/shell/status", { credentials: "same-origin", cache: "no-store" });
    if (res.status === 401) { showLogin(); shellState("Not logged in", "error"); shellNote("Log in to the HQ, then press New PowerShell."); showNewShell(true); return; }
    status = await res.json();
  } catch {
    shellState("Offline", "error");
    shellNote("Can't reach the HQ. Check your connection, then press New PowerShell.");
    showNewShell(true);
    return;
  }
  if (!status.ok) {
    shellState("Not allowed", "error");
    shellNote(status.why || "PowerShell isn't available.");
    return;
  }
  shell.warn = status.warn || "";
  shellNote("");
  let lib;
  try {
    lib = await loadXterm();
  } catch {
    shellState("Couldn't load", "error");
    shellNote("Couldn't load the terminal (xterm.js). Reload the page and try again.");
    return;
  }
  if (!shell.term) {
    shell.term = new lib.Terminal({
      cursorBlink: !reduceMotion,
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, ui-monospace, monospace',
      fontSize: isPhone ? 12 : 13,
      scrollback: 5000,
      theme: { background: "#060a13", foreground: "#d9e2f0", cursor: "#38bdf8", cursorAccent: "#060a13", selectionBackground: "#1e3a5f" },
    });
    shell.fit = new lib.FitAddon();
    shell.term.loadAddon(shell.fit);
    shell.term.open($("shell-screen"));
    shell.term.onData((d) => shellSend({ t: "in", d }));
    shell.term.onResize(({ cols, rows }) => shellSend({ t: "resize", cols, rows }));
    new ResizeObserver(() => fitShell()).observe($("shell-screen"));
  } else {
    shell.term.reset();
  }
  fitShell();
  shell.term.focus();
  connectShell();
}

function fitShell() {
  if ($("shell").hidden || !shell.fit) return;
  try { shell.fit.fit(); } catch { /* not laid out yet */ }
}

function connectShell() {
  shellState("Connecting");
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/shell/connect`);
  Object.assign(shell, { ws, opened: false, ended: false, live: false });
  const startPowerShell = () => {
    shell.opened = true;
    shellState("Starting PowerShell", "working");
    shellNote("");
    shellSend({ t: "open", cols: shell.term.cols, rows: shell.term.rows, cwd: shell.cwd || undefined });
  };
  const pcOffline = () => {
    shellState("PC offline", "error");
    shellNote("Your PC isn't connected. On your PC run  python scripts\\hq_shell.py  (scripts\\autostart.ps1 starts it at log in). This window connects as soon as it's running.");
  };
  ws.onmessage = (e) => {
    if (typeof e.data !== "string" || e.data === "pong") return;
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === "hello") (m.pc ? startPowerShell : pcOffline)();
    else if (m.t === "pc") {
      if (m.online && !shell.opened && !shell.ended) startPowerShell();
      else if (!m.online && !shell.ended) {
        shellState("PC offline", "error");
        shellNote("Your PC disconnected. This PowerShell carries on if the helper reconnects in a few seconds.");
      }
    } else if (m.t === "out") {
      shell.term.write(m.d);
      if (!shell.live) { shell.live = true; shellState("Connected", "working"); shellNote(""); }
    } else if (m.t === "exit") {
      shell.ended = true;
      shell.opened = false;
      shell.term.write(`\r\n\x1b[2m[PowerShell closed${m.reason ? `: ${m.reason}` : ""}]\x1b[0m\r\n`);
      shellState("Closed");
      showNewShell(true);
      ws.close();
    }
  };
  ws.onclose = () => {
    clearInterval(shell.ping);
    if (shell.ws !== ws) return;
    shell.ws = null;
    shell.opened = false;
    if (!shell.ended) {
      shellState("Disconnected", "error");
      shellNote("The connection to the HQ dropped, so that PowerShell was closed. Press New PowerShell to start another.");
    }
    showNewShell(true);
  };
  clearInterval(shell.ping);
  shell.ping = setInterval(() => { if (ws.readyState === 1) ws.send("ping"); }, 30_000); // keeps the connection open
}

function closeShell() {
  shell.ended = true;
  if (shell.ws) shell.ws.close(); // the relay tells your PC to end this PowerShell
  shell.ws = null;
  $("shell").hidden = true;
  if (!term.id) document.body.classList.remove("term-open");
}

$("shell-btn").addEventListener("click", () => openShell());
$("shell-menu").addEventListener("click", () => openShell()); // phones: PowerShell lives in the menu
$("shell-close").addEventListener("click", closeShell);
$("shell-new").addEventListener("click", () => { shell.cwd = ""; startShell(); });
$("shell-size").addEventListener("click", () => {
  shell.big = !shell.big;
  $("shell").classList.toggle("big", shell.big);
  $("shell-size").textContent = shell.big ? "Shorter" : "Taller";
  $("shell-size").setAttribute("aria-pressed", String(shell.big));
  requestAnimationFrame(fitShell);
});

async function removeAgent(a) {
  removeArmed = null;
  if (!app.demo) {
    const res = await fetch(`/api/agents/${encodeURIComponent(a.id)}`, { method: "DELETE", credentials: "same-origin" }).catch(() => null);
    if (!res || !res.ok) {
      $("card").append(h("p", { class: "card-error", role: "alert" }, "Couldn't remove it. Check your connection and try again."));
      return;
    }
  }
  app.agents = app.agents.filter((x) => x.id !== a.id);
  app.selected = null;
  render();
}

function counts() {
  const c = Object.fromEntries(ORDER.map((s) => [s, 0]));
  for (const a of app.agents) c[stateOf(a)]++;
  return c;
}

// What each light colour means, along the bottom of the office (Dec 24 2026). The counts in the top bar show only the
// statuses some bot is in, and only their dots on a narrow window; this names all six. Beside it, the switch to the
// list: the same list as Menu > List view, which has "3D office" at its top to come back.
function renderLegend() {
  $("legend").replaceChildren(
    h("ul", { "aria-label": "What each light colour means" },
      ORDER.map((s) => h("li", { title: `${STATES[s].label}: ${STATES[s].means}` }, h("span", { class: "dot", color: STATES[s].hex }), STATES[s].label))),
    h("button", { type: "button", class: "legend-view", title: "Every bot in one list, by room (also under Menu)", onclick: () => setView("list") }, "List view"));
}

function renderChips() {
  const c = counts();
  const n = needsCount(checkupItems());
  const needs = $("needs-btn");
  needs.classList.toggle("clear", !n);
  needs.title = n ? "Open the Inbox: what's waiting on you, errors, missed runs and bots making nothing" : "Nothing needs you right now. Open the Inbox";
  needs.replaceChildren(h("span", { class: "dot", color: n ? STATES.needs_approval.hex : STATES.working.hex }),
    n ? h("span", {}, h("b", {}, String(n)), ` need${n === 1 ? "s" : ""} you`) : "All clear");
  for (const el of [$("inbox-n"), ...document.querySelectorAll(".phone-nav .tab-n")]) {
    el.hidden = !n;
    el.textContent = String(n);
  }
  $("chips").replaceChildren(...ORDER.filter((s) => c[s] || app.statusFilter === s).map((s) => h("li", {}, h("button", {
    type: "button", "aria-pressed": String(app.statusFilter === s), "aria-label": `${STATES[s].label}: ${c[s]}`,
    title: app.statusFilter === s ? "Show everyone again" : `${STATES[s].label}: ${c[s]}. Click to show only those`,
    onclick: () => filterStatus(s),
  }, h("span", { class: "dot", color: STATES[s].hex }), h("b", {}, String(c[s])), h("span", { class: "chip-l" }, STATES[s].label)))));
}

const found = (a) => !app.find || [a.name, nameOf(a), a.group, a.system].some((x) => String(x || "").toLowerCase().includes(app.find));
function visibleAgents() {
  return app.agents.filter((a) => (app.filter === "all" || a.system === app.filter) && (!app.statusFilter || stateOf(a) === app.statusFilter) && found(a));
}

// a header count, clicked: just those, in the Team list (or the list view); clicked again, everyone
function filterStatus(s) {
  app.statusFilter = app.statusFilter === s ? "" : s;
  if (app.statusFilter && app.view !== "list") $("tab-team").click();
  renderChips();
  renderFilters();
  renderTeam();
  renderList();
}

function renderFilters() {
  const systems = [...new Set(app.agents.map((a) => a.system))].sort();
  if (app.filter !== "all" && !systems.includes(app.filter)) app.filter = "all";
  const chip = (value, text) => h("button", {
    type: "button",
    "aria-pressed": String(app.filter === value),
    onclick: () => { app.filter = value; renderFilters(); renderTeam(); renderList(); },
  }, text);
  const showing = app.statusFilter ? h("button", {
    type: "button", class: "status-filter", "aria-pressed": "true", color: STATES[app.statusFilter].hex,
    title: "Show everyone again", onclick: () => filterStatus(app.statusFilter),
  }, h("span", { class: "dot", color: STATES[app.statusFilter].hex }), `${STATES[app.statusFilter].label} only`, h("span", { "aria-hidden": "true" }, "\u00d7")) : null;
  $("filters").replaceChildren(...[showing, chip("all", "All systems"), ...systems.map((s) => chip(s, s))].filter(Boolean));
}

// sessions first, each followed by its own subagents
function nestSubs(members) {
  const ids = new Set(members.map((a) => a.id));
  const out = [];
  for (const a of members) {
    if (isSub(a)) continue;
    out.push(a);
    out.push(...members.filter((x) => isSub(x) && x.detail.parent === a.id));
  }
  out.push(...members.filter((x) => isSub(x) && !ids.has(x.detail.parent)));
  return out;
}

// "Claude Code: agent-hq" with a Claude Code badge next to it reads as just "agent-hq"
function rowName(a) {
  const n = nameOf(a);
  const pre = `${String(a.system || "").toLowerCase()}: `;
  return !isSub(a) && n.toLowerCase().startsWith(pre) && n.length > pre.length ? n.slice(pre.length) : n;
}
function renderTeam() {
  const panel = $("team");
  const list = visibleAgents();
  if (!list.length) {
    panel.replaceChildren(h("p", { class: "none" }, !app.agents.length ? "No agents have checked in yet."
      : app.find ? `No bot matches \u201c${app.find}\u201d. Press Esc to clear the search.`
      : app.statusFilter ? `None right now. Click ${STATES[app.statusFilter].label} at the top again to see everyone.` : "No agents use this system."));
    return;
  }
  const now = Date.now();
  panel.replaceChildren(
    ...groupsOf(list).map(([name, members]) =>
      h("section", { class: "group" },
        h("h3", {}, name, h("span", {}, String(members.filter((a) => !isSub(a)).length))),
        h("ul", {}, nestSubs(members).map((a) => {
          const st = STATES[stateOf(a)];
          return h("li", {},
            h("button", {
              type: "button",
              class: `row${isSub(a) ? " sub" : ""}${a.id === app.selected ? " on" : ""}`,
              color: st.hex,
              "aria-pressed": String(a.id === app.selected),
              onclick: () => select(a.id, true),
            },
              h("span", { class: "dot", color: st.hex }),
              h("span", { class: "top" }, h("span", { class: "name", title: a.name }, rowName(a)), badge(a.system)),
              live(a.updatedAt, { tag: "time", attrs: { datetime: new Date(a.updatedAt).toISOString(), title: new Date(a.updatedAt).toLocaleString() } }),
              h("span", { class: "msg" }, h("span", { class: "state", color: st.hex }, st.label), a.message || "")
            ));
        }))
      )
    )
  );
}

function bars(rows, colorOf) {
  const max = Math.max(1, ...rows.map((r) => r[1]));
  return h("ul", { class: "bars" }, rows.map(([label, n]) =>
    h("li", {},
      h("span", { class: "lbl", title: label }, label),
      h("span", { class: "track" }, h("span", { class: "fill", color: colorOf(label), width: `${(n / max) * 100}%` })),
      h("span", { class: "n" }, String(n))
    )));
}

// ---------- runs and tokens per bot (from the HQ), and the 14-day bot review ----------

const usageView = { days: 1, data: null, at: 0, demo: null, loading: false, error: "" };
const reviewView = { data: null, at: 0, demo: null, loading: false, error: "" };
const moneyView = { data: null, at: 0, demo: null, loading: false, error: "" };
const KIND_NAMES = { input: "Input", output: "Output", cacheRead: "Cache read", cacheCreation: "Cache write" };
const fmtTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K` : String(n));
const fmtCost = (c) => (c > 0 ? `$${c < 10 ? c.toFixed(2) : Math.round(c)}` : "");
const dayName = (d) => new Date(`${d}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });

// fetch when the tab is open, at most once a minute (the review every 5 minutes)
async function loadPanel(view, url, demoData, maxAge, then) {
  if (view.loading) return;
  if (view.demo === app.demo && Date.now() - view.at < maxAge) return;
  view.loading = true;
  try {
    view.data = app.demo ? demoData() : await getJson(url());
    view.error = "";
  } catch (err) {
    view.error = err.message.replace(" to read reports", "");
  }
  view.demo = app.demo;
  view.at = view.error ? Date.now() - Math.max(0, maxAge - 15_000) : Date.now();
  view.loading = false;
  then();
}
const loadUsage = () => loadPanel(usageView, () => `/api/usage?days=${usageView.days}`, () => demoUsage(usageView.days), 60_000, renderUsage);
const loadMoney = () => loadPanel(moneyView, () => "/api/money", demoMoney, 60_000, renderMoney);
const loadReview = () => loadPanel(reviewView, () => "/api/review", demoReview, 300_000, renderReview);

function demoUsage(days) {
  const rows = app.agents.filter((a) => !isSub(a)).slice(0, 9).map((a, i) => {
    const cc = /claude|codex|gemini/i.test(a.system);
    const total = cc ? Math.round((900_000 / (i + 1)) * days) : 0;
    const tokens = cc ? { input: Math.round(total * 0.04), output: Math.round(total * 0.03), cacheRead: Math.round(total * 0.85), cacheCreation: Math.round(total * 0.08) } : {};
    const cost = cc ? Math.round(total * 0.0000024 * 100) / 100 : 0;
    const limit = app.limits[a.id] ?? (app.defaultLimit || null);
    return { id: a.id, name: a.name, system: a.system, group: a.group, runs: Math.max(1, (9 - i) * days), tokens, total, cost, limit, over: days === 1 && !!limit && cost >= limit };
  }).sort((x, y) => y.total - x.total || y.runs - x.runs);
  const total = rows.reduce((t, r) => ({ runs: t.runs + r.runs, total: t.total + r.total, cost: t.cost + r.cost }), { runs: 0, total: 0, cost: 0 });
  return { days, rows, total, kinds: Object.keys(KIND_NAMES), tokensOn: true };
}

function demoReview() {
  const labels = ["active", "active", "light", "active", "quiet", "active", "new", "light"];
  const today = new Date().toISOString().slice(0, 10);
  const bots = app.agents.filter((a) => !isSub(a)).map((a, i) => {
    const label = labels[i % labels.length];
    const activeDays = { active: 9 + (i % 5), light: 2, quiet: 0, new: 3 }[label];
    return { id: a.id, name: a.name, group: a.group, system: a.system, label, activeDays, runs: activeDays * 2, reports: label === "quiet" ? 0 : 3, lastReport: 0, firstSeen: today };
  });
  const counts = { active: 0, light: 0, quiet: 0, new: 0 };
  for (const b of bots) counts[b.label]++;
  const order = { quiet: 0, light: 1, new: 2, active: 3 };
  bots.sort((x, y) => order[x.label] - order[y.label]);
  return { days: 14, today, trackingSince: "2026-01-01", counts, bots };
}

function usageTable() {
  const d = usageView.data;
  const pick = (days, label) => h("button", { type: "button", "aria-pressed": String(usageView.days === days),
    onclick: () => { if (usageView.days !== days) { usageView.days = days; usageView.at = 0; usageView.data = null; renderUsage(); } } }, label);
  const head = h("div", { class: "usage-head" }, h("h3", {}, "Runs and tokens per bot"), h("div", { class: "seg", role: "group", "aria-label": "Time range" }, pick(1, "Today"), pick(7, "7 days")));
  if (usageView.error && !d) return [head, h("p", {}, usageView.error)];
  if (!d) return [head, h("p", {}, "Loading\u2026")];
  const note = d.tokensOn
    ? "Tokens come from Claude Code, matched to each desk. Cost is what those tokens would cost at API prices; a Claude plan charges its plan price instead. Set a daily limit on a bot's card."
    : "Runs are counted already. For tokens, run  python scripts\\enable_usage.py  once on the PC and restart Claude Code.";
  if (!d.rows.length) return [head, h("p", {}, d.days === 1 ? "No runs yet today." : "No runs in the last 7 days."), h("p", {}, note)];
  const known = new Set(app.agents.map((a) => a.id));
  const limits = d.rows.some((r) => r.limit);
  const rowProps = (r) => {
    const cls = [known.has(r.id) ? "pick" : "", r.over ? "over" : ""].filter(Boolean).join(" ");
    const props = { class: cls || null, title: r.over ? `Passed its ${usd(r.limit)} daily limit` : null };
    if (known.has(r.id)) Object.assign(props, { tabindex: "0", onclick: () => select(r.id, true, true), onkeydown: (e) => { if (e.key === "Enter") select(r.id, true, true); } });
    return props;
  };
  const cell = (r) => {
    const parts = (d.kinds || Object.keys(KIND_NAMES)).filter((k) => r.tokens[k]).map((k) => `${KIND_NAMES[k] || k}: ${r.tokens[k].toLocaleString()}`);
    return h("td", { class: "num", title: parts.join("\n") || null }, r.total ? fmtTokens(r.total) : "");
  };
  return [head,
    h("table", { class: "usage-table" },
      h("thead", {}, h("tr", {}, h("th", {}, "Bot"), h("th", { class: "num" }, "Runs"), h("th", { class: "num" }, "Tokens"), h("th", { class: "num", title: "At API prices" }, "API cost"),
        limits ? h("th", { class: "num", title: "Daily limit at API prices" }, "Limit") : null)),
      h("tbody", {}, d.rows.map((r) => h("tr", rowProps(r),
        h("td", {}, h("span", { class: "dot", color: systemColor(r.system) }), r.name),
        h("td", { class: "num" }, r.runs ? String(r.runs) : ""),
        cell(r),
        h("td", { class: "num" }, r.over ? h("b", { class: "warn" }, fmtCost(r.cost)) : fmtCost(r.cost)),
        limits ? h("td", { class: "num" }, r.limit ? `${fmtCost(r.limit)}${d.days === 1 ? "" : "/day"}` : "") : null))),
      h("tfoot", {}, h("tr", {}, h("td", {}, "All bots"), h("td", { class: "num" }, String(d.total.runs)), h("td", { class: "num" }, d.total.total ? fmtTokens(d.total.total) : ""), h("td", { class: "num" }, fmtCost(d.total.cost)),
        limits ? h("td", {}) : null))),
    h("p", { class: "usage-note" }, note)];
}

function renderUsage() {
  const panel = $("usage");
  if (!panel.hidden) loadUsage();
  const since = Date.now() - 24 * 3600 * 1000;
  const systemOf = Object.fromEntries(app.agents.map((a) => [a.id, a.system]));
  const recent = app.events.filter((e) => e.ts >= since);
  const bySystem = new Map();
  const byAgent = new Map();
  for (const e of recent) {
    const s = systemOf[e.agentId] ?? (/\(subagent\)$/.test(e.name) ? "Claude Code" : "Removed");
    bySystem.set(s, (bySystem.get(s) ?? 0) + 1);
    byAgent.set(e.name, (byAgent.get(e.name) ?? 0) + 1);
  }
  const agentsPerSystem = new Map();
  for (const a of app.agents.filter((x) => !isSub(x))) agentsPerSystem.set(a.system, (agentsPerSystem.get(a.system) ?? 0) + 1);
  const sort = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]);
  panel.replaceChildren(h("div", { class: "usage" },
    usageTable(),
    h("h3", {}, "Activity in the last 24 hours, by system"),
    h("p", {}, "Counts status changes, such as starting work or finishing."),
    bySystem.size ? bars(sort(bySystem), systemColor) : h("p", {}, "Nothing yet today."),
    h("h3", {}, "Busiest agents, last 24 hours"),
    byAgent.size ? bars(sort(byAgent).slice(0, 8), () => "var(--accent)") : h("p", {}, "Nothing yet today."),
    h("h3", {}, "Agents by system"),
    agentsPerSystem.size ? bars(sort(agentsPerSystem), systemColor) : h("p", {}, "No agents yet.")
  ));
}

// ======================================================================
// Money: your P&L ledger (scripts/money.py sends its summary hourly) and this month's API spending.
// Amounts arrive in cents.

const money = (c, sign = true) => {
  const v = `$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (!sign) return c < 0 ? `\u2212${v}` : v;
  return c > 0 ? `+${v}` : c < 0 ? `\u2212${v}` : v;
};
const pct = (x) => (x === null || x === undefined ? "" : `${x > 0 ? "+" : x < 0 ? "\u2212" : ""}${Math.abs(x * 100).toFixed(1)}%`);
const signed = (c) => h("span", { class: c > 0 ? "gain" : c < 0 ? "loss" : "" }, money(c));
const monthName = (ym) => (ym ? new Date(`${ym}-15T12:00:00`).toLocaleDateString([], { month: "long" }) : "This month");

function demoMoney() {
  const now = Date.now();
  const t = (income, expenses, bets, hours = 0) => ({ income, expenses, bets, net: income - expenses + bets, hours });
  return {
    money: {
      updated: now - 12 * 60_000, month: new Date().toISOString().slice(0, 7),
      monthTotal: t(4120, 2200, 189), allTotal: t(4120, 2200, 958, 6),
      systems: [
        { name: "kalshi", month: t(0, 0, 189), all: t(0, 0, 958),
          record: { wins: 10, losses: 1, voids: 0, open: 1, openStake: 900, staked: 10900, roi: 0.088, roiLo: -0.09, roiHi: 0.27, verdict: "Too few bets to judge (11/30)" } },
        { name: "history-channel", month: t(4120, 2200, 0, 4), all: t(4120, 2200, 0, 6), record: null },
      ],
      open: [{ system: "kalshi", market: "KXHIGHNY-26DEC17-B44.5", side: "no", price: 0.9, stake: 900, status: "open", date: "2026-12-17" }],
      recent: [
        { system: "kalshi", market: "KXHIGHCHI-26DEC16-B30.5", side: "no", price: 0.88, stake: 1000, status: "won", pnl: 136, date: "2026-12-16" },
        { system: "kalshi", market: "KXHIGHMIA-26DEC15-B80.5", side: "no", price: 0.85, stake: 1000, status: "lost", pnl: -1000, date: "2026-12-15" },
      ],
    },
    spend: { total: 14.62, rows: [{ id: app.agents[0]?.id, name: app.agents[0]?.name || "Claude Code", system: "Claude Code", cost: 11.4 },
      { id: app.agents[1]?.id, name: app.agents[1]?.name || "Codex", system: "Codex", cost: 3.22 }] },
  };
}

// ======================================================================
// Log a Kalshi bet you placed (POST /api/bet): your P&L ledger on the PC gets it, under "kalshi", with the
// ticker in its name so the Money bot settles it when Kalshi grades the market. It only logs; it never bets.

const betBox = buildBetBox();

function buildBetBox() {
  const input = (name, attrs) => h("input", { name, autocomplete: "off", ...attrs });
  const ticker = input("ticker", { type: "text", required: "", spellcheck: "false", placeholder: "KXHIGHNY-26DEC18-B45.5, or paste the market's link" });
  const label = input("label", { type: "text", maxlength: "100", placeholder: "NYC high Dec 18: NO 45 to 46 (optional)" });
  const side = h("select", { name: "side" }, h("option", { value: "no" }, "NO"), h("option", { value: "yes" }, "YES"));
  const PRICE_HINT = "96";
  const price = input("price", { type: "number", min: "1", max: "99", step: "1", required: "", inputmode: "numeric", placeholder: PRICE_HINT });
  const contracts = input("contracts", { type: "number", min: "1", step: "1", required: "", inputmode: "numeric", placeholder: "20" });
  const fee = input("fee", { type: "number", min: "0", step: "0.01", inputmode: "decimal", placeholder: "0.00" });
  const note = input("note", { type: "text", maxlength: "100", placeholder: "Me 10 + Friend 10 (optional)" });
  const total = h("p", { class: "bet-total" });
  const status = h("p", { class: "bet-note", role: "status" });
  const submit = h("button", { type: "submit", class: "btn btn-solid" }, "Log bet");
  const field = (text, el) => h("label", { class: "bet-field" }, h("span", {}, text), el);
  const TICKER = /\b(KX[A-Z0-9]+-[A-Z0-9]+(?:-[A-Z0-9.]+)?)\b/;
  let rid = "";
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");
  const update = () => {
    rid = ""; // a changed bet is a new bet
    const p = Number(price.value), n = Number(contracts.value);
    total.textContent = p >= 1 && p <= 99 && n >= 1 ? `Stake ${money(Math.round(p * n), false)}. Pays ${money(n * 100, false)} if ${side.value.toUpperCase()} wins.` : "";
  };
  const form = h("form", { class: "bet-form", oninput: update, onchange: update, onsubmit: async (e) => {
    e.preventDefault();
    const t = (ticker.value.toUpperCase().match(TICKER) || [])[1];
    if (!t) { status.textContent = "That isn't a Kalshi ticker. Copy it from the market page, or paste the page's link."; return; }
    rid ||= newId(); // pressing twice logs it once
    const bet = { ticker: t, side: side.value, price: Number(price.value), contracts: Number(contracts.value),
      fee: Math.round(Number(fee.value || 0) * 100), label: label.value.trim(), note: note.value.trim(), rid };
    submit.disabled = true;
    status.textContent = "Logging it in your ledger\u2026";
    let data;
    if (app.demo) data = { ok: true, note: `Logged (simulated): ${money(bet.price * bet.contracts, false)} on ${bet.side.toUpperCase()} at ${bet.price}\u00a2.` };
    else {
      try {
        const res = await fetch("/api/bet", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(bet) });
        data = await res.json().catch(() => ({}));
      } catch {
        data = { ok: false, error: "Can't reach the HQ. Check your connection." };
      }
    }
    submit.disabled = false;
    status.textContent = data.ok ? `${data.note || "Logged."} The Money tab updates in a few seconds.` : data.error || "That didn't work.";
    if (data.ok) {
      for (const el of [ticker, label, price, contracts, fee, note]) el.value = "";
      price.placeholder = PRICE_HINT;
      total.textContent = "";
      rid = "";
      setTimeout(() => { moneyView.at = 0; loadMoney(); }, 6000);
    }
  } },
    field("Kalshi ticker or link", ticker),
    field("What it is", label),
    h("div", { class: "bet-row" }, field("Side", side), field("Price paid (\u00a2)", price), field("Contracts", contracts), field("Fee ($)", fee)),
    field("Note", note),
    total,
    h("div", { class: "actions" }, submit),
    status);
  const box = h("details", { class: "bet-box" },
    h("summary", {}, "Log a Kalshi bet"),
    h("p", { class: "bet-help" }, "After you place a bet, log it here. It goes in your P&L ledger on your PC and settles by itself when Kalshi grades the market. This only records it; it never places a bet."),
    form);
  // From "Log my bet" beside a pick: the market, side and name are the pick's. The price is left for you to enter
  // (the desk's price is only shown as a hint), because what you paid is rarely what the desk read hours earlier;
  // so are the contracts and the fee.
  box.fill = (b, what) => {
    ticker.value = b.ticker;
    side.value = b.side === "yes" ? "yes" : "no";
    label.value = String(what || "").slice(0, 100);
    price.value = contracts.value = fee.value = "";
    price.placeholder = b.price ? String(b.price) : PRICE_HINT;
    update();
    status.textContent = `Filled in from the pick${b.price ? `, which the desk read at ${b.price}\u00a2` : ""}. Enter the price you paid, how many contracts and the fee, then Log bet.`;
    box.open = true;
  };
  return box;
}

function renderMoney() {
  const panel = $("money");
  if (!panel.hidden) loadMoney();
  drawMoneyScreen();
  checkSettled();
  const d = moneyView.data;
  if (!d) {
    panel.replaceChildren(h("div", { class: "usage" }, h("p", {}, moneyView.error || "Loading\u2026")));
    return;
  }
  const m = d.money;
  const spend = d.spend || { total: 0, rows: [] };
  const parts = [];
  if (!m) {
    parts.push(h("h3", {}, "Money"),
      h("p", {}, "Nothing from your P&L ledger yet. On the PC, run  python scripts\\money.py --once  to send it, then keep it running with  autostart.ps1 -Only \"Money\"."));
  } else {
    const month = monthName(m.month);
    const bets = m.systems.filter((s) => s.record);
    const wins = bets.reduce((n, s) => n + s.record.wins, 0);
    const losses = bets.reduce((n, s) => n + s.record.losses, 0);
    const open = m.open.length;
    const openStake = m.open.reduce((n, b) => n + b.stake, 0);
    parts.push(
      h("p", { class: "money-src" }, `From your P&L ledger, updated ${ago(m.updated)} ago. Net is income minus expenses plus settled bets.`),
      h("ul", { class: "money-stats" },
        h("li", {}, h("span", {}, month), h("b", { class: m.monthTotal.net > 0 ? "gain" : m.monthTotal.net < 0 ? "loss" : "" }, money(m.monthTotal.net))),
        h("li", {}, h("span", {}, "All time"), h("b", { class: m.allTotal.net > 0 ? "gain" : m.allTotal.net < 0 ? "loss" : "" }, money(m.allTotal.net))),
        h("li", {}, h("span", {}, "Bets won\u2013lost"), h("b", {}, `${wins}\u2013${losses}`)),
        h("li", {}, h("span", {}, "Open bets"), h("b", {}, String(open)), open ? h("small", {}, `${money(openStake, false)} at stake`) : null)),
      h("h3", {}, "By system"),
      h("table", { class: "usage-table money-table" },
        h("thead", {}, h("tr", {}, h("th", {}, "System"), h("th", { class: "num" }, month), h("th", { class: "num" }, "All time"))),
        h("tbody", {}, m.systems.map((s) => {
          const tip = (t) => `Income ${money(t.income, false)}, expenses ${money(t.expenses, false)}, bets ${money(t.bets)}${t.hours ? `, ${t.hours} h (${money(Math.round(t.net / t.hours))}/h)` : ""}`;
          return h("tr", {}, h("td", {}, s.name),
            h("td", { class: "num", title: tip(s.month) }, signed(s.month.net)),
            h("td", { class: "num", title: tip(s.all) }, signed(s.all.net)));
        })),
        h("tfoot", {}, h("tr", {}, h("td", {}, "Total"), h("td", { class: "num" }, signed(m.monthTotal.net)), h("td", { class: "num" }, signed(m.allTotal.net))))));
    if (bets.length) {
      parts.push(h("h3", {}, "Betting, all time"), h("ul", { class: "money-list" }, bets.map((s) => {
        const r = s.record;
        const range = r.roiLo != null && r.roiHi != null ? ` (likely ${pct(r.roiLo)} to ${pct(r.roiHi)})` : "";
        const brier = r.brierModel != null && r.brierMarket != null
          ? ` Forecasts scored ${r.brierModel.toFixed(3)} against the price's ${r.brierMarket.toFixed(3)} (lower is better).` : "";
        return h("li", {}, h("b", {}, s.name),
          h("span", {}, `${r.wins} won, ${r.losses} lost${r.voids ? `, ${r.voids} void` : ""}. Staked ${money(r.staked, false)}, `,
            signed(s.all.bets), r.roi != null ? ` (${pct(r.roi)} ROI${range}).` : ".", brier),
          h("span", { class: "money-verdict" }, r.verdict));
      })));
    }
    const betRow = (b, done) => h("li", {},
      h("span", { class: "money-when" }, b.date ? dayName(b.date) : ""),
      h("span", { class: "money-market" }, b.market, h("small", {}, `${b.system}, ${(b.side || "").toUpperCase()} at ${b.price != null ? Math.round(b.price * 100) + "\u00a2" : "?"}, ${money(b.stake, false)}`)),
      h("span", { class: "num" }, done ? (b.status === "void" ? "void" : signed(b.pnl ?? 0)) : "open"));
    if (m.open.length) parts.push(h("h3", {}, "Open bets"), h("ul", { class: "money-bets" }, m.open.map((b) => betRow(b, false))));
    if (m.recent.length) parts.push(h("h3", {}, "Recent results"), h("ul", { class: "money-bets" }, m.recent.map((b) => betRow(b, true))));
  }
  parts.push(h("h3", {}, "API spending this month"),
    spend.rows.length ? h("ul", { class: "money-list" },
      spend.rows.slice(0, 8).map((r) => h("li", { class: "money-spend" }, h("span", {}, h("span", { class: "dot", color: systemColor(r.system) }), r.name), h("span", { class: "num" }, fmtCost(r.cost)))),
      h("li", { class: "money-spend total" }, h("span", {}, "All bots"), h("span", { class: "num" }, fmtCost(spend.total) || "$0.00")))
      : h("p", {}, "No token costs counted this month."),
    h("p", { class: "usage-note" }, "API spending is what the tokens would cost at API prices; a Claude plan charges its plan price instead, so it isn't taken off your net. The Money bot reads your ledger and Kalshi's results; it never places a bet."));
  // the bet form keeps what you've typed: it's built once and kept while the rest redraws
  let main = panel.querySelector(":scope > .money-main");
  if (!main || !panel.contains(betBox)) {
    main = h("div", { class: "money-main" });
    panel.replaceChildren(betBox, main);
  }
  main.replaceChildren(h("div", { class: "usage money" }, parts));
}

function renderActivity() {
  const panel = $("activity");
  if (!app.events.length) {
    panel.replaceChildren(h("p", { class: "none" }, "Status changes will show up here."));
    return;
  }
  panel.replaceChildren(
    h("ol", { class: "events" }, app.events.map((e) => {
      const st = STATES[e.status] ?? STATES.idle;
      return h("li", {},
        h("span", { class: "dot", color: st.hex }),
        h("span", { class: "what" }, h("b", {}, e.name), ` ${st.verb}`, e.message ? h("span", {}, e.message) : null),
        h("time", { datetime: new Date(e.ts).toISOString() }, clock(e.ts))
      );
    }))
  );
}

const runTime = (ts) => new Date(ts).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
// a scheduled bot whose next run came and went with no check-in (the PC off or asleep, or the bot stopped). Not one
// whose task was still running on the PC then (detail.alive, set by the Worker's missedWatch) until it has been
// silent for 3 hours: some bots run quiet jobs between reports
const missedRun = (a, now = Date.now()) => {
  const next = Number(a.detail?.nextRun);
  if (!(next > 0 && now > next + 30 * 60_000 && a.updatedAt < next && stateOf(a) !== "working")) return 0;
  return Number(a.detail.alive) === next && now < next + 3 * 3600_000 ? 0 : next;
};
// why, as far as the HQ can tell: with the PC reachable it's the bot that stopped or got stuck, and Restart is on its card
const missedWhy = (a) => {
  if (app.demo || !pcState.on || !pcState.online) return "The PC was probably off or asleep. It catches up the next time you log on.";
  if (taskFor(a)?.state === "Running") return "It's running on your PC but hasn't reported since, so it may be stuck. Restart it on its card.";
  return "Your PC is on but it hasn't checked in since. If it doesn't catch up soon, it has stopped: restart it on its card.";
};
// the PC a bot last reported from, and whether its check-ins are going back and forth between two (the Worker's twoPcs)
const twoPcs = (pc, now = Date.now()) => {
  if (!pc || now - (Number(pc.flipAt) || 0) >= 2 * 3600_000) return false;
  const flips = Number(pc.flips) || 0;
  return flips >= 3 || (flips >= 2 && Number(pc.gap) <= 5 * 60_000);
};
const botPcText = (pc) => {
  if (!pc?.h) return null;
  if (!twoPcs(pc)) return pc.h;
  return h("span", {}, h("b", { class: "warn" }, `${pc.h} and ${pc.prev?.h || "another PC"}`), ", in turn: two copies are running. Turn one off.");
};
// a bot that reports output, still running, with nothing produced for its "days" (the Worker's noOutput)
const noOutput = (a, now = Date.now()) => {
  const o = a.detail?.output;
  if (!o || isSub(a)) return null;
  const from = Number(o.at) || Number(o.since) || 0;
  const span = (Number(o.days) || 2) * 86400_000;
  if (!from || now - from < span || now - a.updatedAt > span) return null;
  return { days: Math.floor((now - from) / 86400_000), what: o.what || "results", from };
};
function scheduleText(a, d) {
  const missed = missedRun(a);
  // your PC is off because you turned it off: its bots are paused, which isn't a missed run
  if (missed && pcOffByYou()) return `${d.schedule}. Paused while your PC is off; it runs when you sign in again.`;
  if (missed) return h("span", {}, `${d.schedule}. `, h("b", { class: "warn" }, `Missed ${runTime(missed)}`), ", it runs when you next log on.");
  return d.nextRun ? `${d.schedule}. Next: ${runTime(d.nextRun)}` : d.schedule;
}

// ======================================================================
// Is your PC there? (GET /api/pc) Its PowerShell helper says "ping" to the HQ every minute; three missed
// and the PC counts as offline: asleep, off or without internet. Bots on it don't run until it's back.

// you: {at, why} when it's off because you turned it off yourself (its helper said so as Windows closed, with you
// at the keyboard; offByYou in src/index.js). Then nothing here is an alert, and its bots are paused, not missing runs.
const pcState = { at: 0, on: false, online: true, seen: null, bots: null, last: null, health: null, you: null };
// The last time it was offline and why ({off, on, why}): the HQ asks the PC what Windows logged once it is back
// (pcBackWatch in src/index.js) and sends it here for 12 hours.
const PC_WAS_OFF_MS = 12 * 3600_000;
const pcWasOff = (now = Date.now()) => (!pcOffline() && pcState.last && now - pcState.last.on < PC_WAS_OFF_MS ? pcState.last : null);
// "9:35 PM" for today, "Wed 9:29 PM" for another day
function pcClock(t, now = Date.now()) {
  const d = new Date(t);
  const today = d.toDateString() === new Date(now).toDateString();
  return d.toLocaleString([], today ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" });
}

async function loadPc() {
  if (app.demo) return;
  pcState.at = Date.now();
  try {
    const res = await fetch("/api/pc", { credentials: "same-origin", cache: "no-store" });
    if (!res.ok) return;
    const p = await res.json();
    const last = p.last && Number(p.last.off) > 0 && Number(p.last.on) > 0 ? { off: Number(p.last.off), on: Number(p.last.on), why: String(p.last.why || "") } : null;
    // what the daily PC health check found that you haven't said Got it to: {t, known, items: [{k, s}]}
    const found = (Array.isArray(p.health?.items) ? p.health.items : []).filter((i) => i && typeof i.k === "string" && typeof i.s === "string").map((i) => ({ k: i.k, s: i.s }));
    const health = found.length ? { t: Number(p.health.t) || 0, known: Number(p.health.known) || 0, items: found } : null;
    const you = p.you && Number(p.you.at) > 0 ? { at: Number(p.you.at), why: p.you.why === "logoff" ? "logoff" : "off" } : null;
    Object.assign(pcState, { on: !!p.on, online: p.online !== false, seen: Number(p.seen) || null, bots: Number(p.bots) || null, last, health, you });
  } catch {
    return; // the HQ itself is unreachable: the connection label already says so
  }
  renderPc();
  renderChips(); // "N need you" counts the Inbox's lines, and what the PC says changes them (paused bots aren't missed runs)
  renderCheckup();
  renderCard(); // an open card's Schedule line says "Paused" or "Missed" by it too
}

// never connected (PowerShell not set up) doesn't count as offline
const pcOffline = () => !app.demo && pcState.on && !pcState.online && !!pcState.seen;

// the PC's Python bots still checking in after the helper went quiet: the PC is on, only the helper is gone
const helperOnly = () => !!pcState.bots && Date.now() - pcState.bots < 30 * 60_000 && pcState.bots > pcState.seen;
// off because you turned it off yourself: {at, why}, else null
const pcOffByYou = () => (pcOffline() && !helperOnly() ? pcState.you : null);
const pcYouDid = (you) => (you.why === "logoff" ? "you signed out" : "you turned it off");

function pcText() {
  const you = pcOffByYou();
  if (you) {
    const n = app.agents.filter((a) => missedRun(a)).length;
    return `Off since ${pcClock(you.at)}. ${n ? `${n} bot${n === 1 ? " is" : "s are"} paused and catch${n === 1 ? "es" : ""} up` : "Its bots are paused and run again"} when you sign in. `
      + "Nothing is wrong: a crash, sleep or a lost connection would show here as an alert.";
  }
  const since = new Date(pcState.seen);
  const today = since.toDateString() === new Date().toDateString();
  const when = since.toLocaleString([], today ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" });
  if (helperOnly()) return `Your PC is on and its bots are checking in, but the HQ hasn't reached it since ${when}, so Run now and PowerShell won't work. Restart "AgentHQ - PowerShell helper" in Task Scheduler.`;
  return `Not connected since ${when}, so the bots on it aren't running. It may be asleep, off or without internet, or its PowerShell helper stopped.`;
}

function renderPc() {
  const b = $("pc-off");
  const off = pcOffline();
  b.hidden = !off;
  if (!off) return;
  const you = pcOffByYou();
  b.classList.toggle("calm", !!you); // not an alert: you turned it off
  b.textContent = you ? `PC off ${ago(you.at)}, by you` : helperOnly() ? `PowerShell helper offline ${ago(pcState.seen)}` : `PC offline ${ago(pcState.seen)}`;
  b.title = `${you ? `Your PC is off: ${pcYouDid(you)}. ` : ""}${pcText()} Click for the Inbox.`;
}
$("pc-off").addEventListener("click", () => $("tab-checkup").click());
setInterval(() => { if (pcOffline()) renderPc(); }, 60_000); // keeps "offline 2h" current

// Everything the Inbox lists: [agent, state, title, detail, show what it's waiting on]
function checkupItems(now = Date.now()) {
  const items = [];
  // off because you turned it off: a line to read, which doesn't count as needing you
  const you = pcOffByYou();
  if (you) items.push([{ id: "pc" }, "idle", `Your PC is off: ${pcYouDid(you)}`, pcText()]);
  else if (pcOffline()) items.push([{ id: "pc" }, "error", helperOnly() ? "The PowerShell helper isn't connected" : "Your PC is offline", pcText()]);
  // back now: when it was off and why, there to read for 12 hours (it doesn't count as needing you)
  const was = pcWasOff(now);
  if (was) items.push([{ id: "pc" }, "idle", `Your PC was off from ${pcClock(was.off, now)} to ${pcClock(was.on, now)}`, was.why]);
  // the daily PC health check found something you haven't said Got it to (pcHealthWatch in src/index.js)
  const hp = pcState.health;
  if (hp) items.push([{ id: "pc" }, "needs_approval", `PC health: ${hp.items.length === 1 ? "1 thing" : `${hp.items.length} things`} to look at`,
    `Checked ${pcClock(hp.t, now)}, from Windows' own records on your PC.${hp.known ? ` ${hp.known} more you've already seen.` : ""}`, false, "", healthBox]);
  for (const a of app.agents) {
    const st = stateOf(a);
    const age = now - a.updatedAt;
    const missed = you ? 0 : missedRun(a, now); // paused with the PC you turned off: counted on its line above
    if (missed) items.push([a, "needs_approval", `${a.name} missed its ${runTime(missed)} run`, missedWhy(a)]);
    const none = noOutput(a, now);
    if (none) items.push([a, "needs_approval", `${a.name} has made no ${none.what} in ${none.days} days`,
      `It keeps running and checking in, so something upstream is probably blocking it (last ${none.what}: ${runTime(none.from)}).`, false, "empty"]);
    const over = isSub(a) ? null : app.overLimit[a.id];
    if (over) items.push([a, "needs_approval", `${a.name} passed its ${usd(over.limit)} daily limit`, stopsAtLimit(a)
      ? `${usd(over.spent)} today at API prices. It stops at the limit: its run is ended and it won't start again today. Raise the limit on its card to let it run.`
      : `${usd(over.spent)} today at API prices. It keeps running: stop it from its session if you want, or change the limit on its card.`]);
    if (st === "error") items.push([a, st, `${a.name} stopped with an error`, a.message || "Check its logs, then run it again.", false, isSub(a) ? "" : "error"]);
    else if (st === "needs_approval") items.push([a, st, `${a.name} is waiting on you`,
      a.message || (inSession(a) ? "Open its session to approve or deny." : "It's waiting on you"), true]);
    else if (st === "no_update") items.push([a, st, `${a.name} went quiet ${ago(a.updatedAt, now)} ago while working`, "It may have crashed or lost its connection."]);
    // a ship desk ("goodpicks ships", system Git) only reports when you ship: it gets a month before this, not 3 days
    else if (age > (a.system === "Git" ? 30 : 3) * 24 * 3600 * 1000) items.push([a, "idle", `${a.name} hasn't checked in for ${ago(a.updatedAt, now)}`, "Retired? Click it, then use Remove from office on its card."]);
  }
  return items;
}
// how many of them need you (a bot that's been quiet for days is tidying up, not urgent)
const needsCount = (items) => items.filter(([, st]) => st !== "idle").length;

function renderCheckup() {
  const panel = $("checkup-list");
  renderChiefSlot();
  renderPushBox();
  renderReview();
  const now = Date.now();
  const items = checkupItems(now);
  // redraw only when something changed, so an open list doesn't jump on every refresh
  const key = JSON.stringify([items.map(([a, st, title, sub, ask]) => [a.id, st, title, sub, ask ? a.detail?.ask ?? null : null]),
    app.agents.length, [...checkupOpen], seenState, snoozeState, fileState, pcTasks.off, pcOffline() && pcState.seen, pcState.you?.at ?? 0,
    itemState.busy, itemState.note, [...itemState.done], whyKey(), healthState.busy, healthState.note, (pcState.health?.items || []).map((i) => i.k)]);
  if (key === checkupKey && panel.childElementCount) return;
  checkupKey = key;
  if (!items.length) {
    panel.replaceChildren(h("p", { class: "ok" }, h("span", { class: "dot", color: STATES.working.hex }), app.agents.length ? "Nothing needs you. Every agent looks healthy." : "No agents to check yet."));
    return;
  }
  // a line about the PC itself wraps: its reason or findings are sentences, not a one-line status
  panel.replaceChildren(h("ul", { class: "checks" }, items.map(([a, st, title, sub, ask, why, extra]) =>
    h("li", {}, h("span", { class: "dot", color: STATES[st].hex }),
      h("span", {}, h("b", {}, title), h("span", { class: a.id === "pc" ? "sub wrap" : "sub" }, sub), ask ? waitingDetails(a) : null,
        why ? h("span", { class: "why-row" }, whyButton(a, why)) : null, extra ? extra() : null), h("span", {}))
  )));
}

// The PC health line's findings, and Got it (POST /api/pc/health). The HQ still knows them (Chief reads them all);
// the line comes back only when something new turns up.
const healthState = { busy: false, note: "" };
function healthBox() {
  const hp = pcState.health;
  if (!hp) return null;
  return h("span", { class: "health" },
    h("ul", { class: "health-items" }, hp.items.map((i) => h("li", {}, i.s))),
    h("span", { class: "why-row" },
      h("button", { type: "button", class: "btn", disabled: healthState.busy ? "" : null,
        title: "You've read these. The line comes back only if something new turns up.", onclick: healthGotIt }, healthState.busy ? "Saving\u2026" : "Got it"),
      healthState.note ? h("span", { class: "ask-file-note", role: "status" }, ` ${healthState.note}`) : null));
}
async function healthGotIt() {
  const hp = pcState.health;
  if (!hp || healthState.busy) return;
  Object.assign(healthState, { busy: true, note: "" });
  renderCheckup();
  let data = { ok: true };
  if (!app.demo) {
    try {
      const res = await fetch("/api/pc/health", { method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ seen: hp.items.map((i) => i.k) }) });
      data = await res.json().catch(() => ({}));
      if (!data.ok && !data.error) data.error = `That didn't work (${res.status}).`;
    } catch {
      data = { ok: false, error: "Can't reach the HQ. Check your connection." };
    }
  }
  Object.assign(healthState, { busy: false, note: data.ok ? "" : data.error });
  if (data.ok) pcState.health = null;
  renderCheckup();
  renderChips();
}

const REVIEW = {
  quiet: { name: "Quiet", hex: STATES.error.hex },
  light: { name: "Light use", hex: STATES.needs_approval.hex },
  new: { name: "New", hex: "#6366f1" },
  active: { name: "Active", hex: STATES.working.hex },
};

function renderReview() {
  const slot = $("review-slot");
  if (!$("checkup").hidden) loadReview();
  const d = reviewView.data;
  const head = h("h3", {}, "Bot review, last 14 days");
  if (!d) {
    slot.replaceChildren(h("section", { class: "review" }, head, h("p", {}, reviewView.error || "Loading\u2026")));
    return;
  }
  const pickable = (b) => ({ tabindex: "0", onclick: () => select(b.id, true, true), onkeydown: (e) => { if (e.key === "Enter") select(b.id, true, true); } });
  const why = (b) => {
    if (b.label === "quiet") return "No check-in for two weeks. Still needed? Click it, then Remove from office.";
    if (b.label === "new") return `First seen ${dayName(b.firstSeen)}. ${b.runs} run${b.runs === 1 ? "" : "s"} so far.`;
    const report = b.lastReport ? ` Last report ${new Date(b.lastReport).toLocaleDateString([], { month: "short", day: "numeric" })}.` : "";
    return b.activeDays ? `Ran on ${b.activeDays} of 14 days, ${b.runs} run${b.runs === 1 ? "" : "s"}.${report}` : `Checked in, but no runs counted yet.${report}`;
  };
  const watch = d.bots.filter((b) => b.label !== "active");
  const active = d.bots.filter((b) => b.label === "active");
  const since = d.trackingSince > lastFortnight(d.today) ? h("p", { class: "usage-note" }, `Counting since ${dayName(d.trackingSince)}, so a bot may look lighter than it is until two weeks have passed.`) : null;
  slot.replaceChildren(h("section", { class: "review" }, head,
    h("ul", { class: "review-counts" }, Object.entries(REVIEW).map(([k, v]) => h("li", { color: v.hex }, h("b", {}, String(d.counts[k] ?? 0)), v.name))),
    watch.length ? h("ul", { class: "checks" }, watch.map((b) => h("li", { class: "pick", ...pickable(b) },
      h("span", { class: "dot", color: REVIEW[b.label].hex }),
      h("span", {}, h("b", {}, b.name), " ", h("span", { class: "chip", color: REVIEW[b.label].hex }, REVIEW[b.label].name), h("span", { class: "sub" }, why(b))),
      h("span", {})))) : h("p", { class: "ok" }, "Every bot ran on at least 5 of the last 14 days."),
    active.length ? h("details", { class: "review-active" }, h("summary", {}, `${active.length} active bot${active.length === 1 ? "" : "s"}`),
      h("ul", {}, active.map((b) => h("li", { class: "pick", ...pickable(b) }, h("span", {}, b.name), h("span", { class: "n" }, `${b.activeDays} of 14 days`))))) : null,
    since));
}
const lastFortnight = (today) => new Date(Date.parse(`${today}T12:00:00Z`) - 13 * 86_400_000).toISOString().slice(0, 10);

function renderList() {
  if (app.view !== "list" || isPhone) return;
  const now = Date.now();
  const rows = [];
  for (const [name, members] of groupsOf(visibleAgents())) {
    rows.push(h("tr", { class: "grp" }, h("td", { colspan: "5" }, name.toUpperCase())));
    for (const a of nestSubs(members)) {
      const st = STATES[stateOf(a)];
      rows.push(h("tr", { class: `${isSub(a) ? "sub " : ""}${a.id === app.selected ? "on" : ""}`.trim(), onclick: () => select(a.id), tabindex: "0", onkeydown: (e) => { if (e.key === "Enter") select(a.id); } },
        h("td", {}, nameOf(a)),
        h("td", {}, badge(a.system)),
        h("td", {}, h("span", { class: "st", color: st.hex }, h("span", { class: "dot", color: st.hex }), st.label)),
        h("td", {}, a.message || ""),
        h("td", {}, live(a.updatedAt, { after: " ago" }))
      ));
    }
  }
  $("list-rows").replaceChildren(rows.length
    ? h("table", {}, h("thead", {}, h("tr", {}, ["Agent", "System", "Status", "Message", "Updated"].map((c) => h("th", {}, c)))), h("tbody", {}, rows))
    : h("p", { class: "none" }, "No agents have checked in yet."));
}

// ======================================================================
// Done: what the bots finished (GET /api/done). Every finished run (answered) and error a bot reports,
// with its note and the reports it posted, newest first, grouped by day. The HQ keeps them 30 days.
// Claude Code sessions stay out (they answer every turn); their ship desks stand for that work.

const DONE_RANGES = [["today", "Today"], ["week", "7 days"], ["month", "30 days"]];
const doneView = { range: store.get("hq-done-range", "today"), room: "", data: null, error: "", at: 0, open: new Set() };

function doneSince(range) {
  if (range === "month") return Date.now() - 30 * 86400_000;
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  if (range === "week") d.setDate(d.getDate() - 6);
  return d.getTime();
}

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
}

function demoDone() {
  const now = Date.now();
  const runs = app.agents.filter((a) => !isSub(a) && a.message).map((a, i) => ({
    id: i + 1, agentId: a.id, name: a.name, group: a.group, system: a.system,
    status: stateOf(a) === "error" ? "error" : "answered", message: a.message, note: "", ts: now - i * 23 * 60_000,
  }));
  return { runs, reports: [] };
}

async function loadDone() {
  doneView.at = Date.now();
  if (app.demo) { doneView.data = demoDone(); doneView.error = ""; renderDone(); return; }
  const range = doneView.range;
  try {
    const d = await getJson(`/api/done?since=${doneSince(range)}`);
    if (range !== doneView.range) return; // another range was picked while this one loaded
    doneView.data = d;
    doneView.error = "";
  } catch (err) {
    doneView.error = err.message;
  }
  renderDone();
}

function doneRow(x) {
  const st = STATES[x.report ? "answered" : x.status] ?? STATES.answered;
  const here = app.agents.some((a) => a.id === x.agentId);
  const who = here
    ? h("button", { type: "button", class: "done-who", title: "Show this bot's card", onclick: () => select(x.agentId, false, true) }, x.name)
    : h("span", { class: "done-who" }, x.name);
  const what = x.report
    ? h("button", { type: "button", class: "done-report", onclick: () => openReport(x.agentId, x.id) }, `Report: ${x.title}`)
    : h("span", { class: "done-msg" }, x.message || (x.status === "error" ? "Hit an error" : x.status === "needs_approval" ? "Has something for you" : "Finished a run"));
  const tag = x.status === "needs_approval" ? h("span", { class: "done-tag", color: st.hex }, "Ready for you") : null;
  const open = doneView.open.has(x.key);
  const toggle = () => { if (open) doneView.open.delete(x.key); else doneView.open.add(x.key); renderDone(); };
  const note = !x.report && x.note && x.note !== x.message
    ? h("span", { class: open ? "done-detail open" : "done-detail", title: open ? "Click to fold" : "Click to read all of it", onclick: toggle }, x.note)
    : null;
  return h("li", { class: x.status === "error" ? "err" : null },
    h("time", { datetime: new Date(x.ts).toISOString() }, clock(x.ts)),
    h("span", { class: "dot", color: st.hex }),
    h("span", { class: "done-body" },
      h("span", { class: "done-line" }, who, x.group ? h("span", { class: "done-room" }, x.group) : null, tag, what),
      note));
}

function renderDone() {
  if (app.view !== "done") return;
  const panel = $("doneview");
  const pick = (k) => {
    if (doneView.range === k) return;
    doneView.range = k;
    store.set("hq-done-range", k);
    doneView.data = null;
    renderDone();
    loadDone();
  };
  const head = h("div", { class: "done-head" },
    h("div", {}, h("h2", {}, "What the bots finished"),
      h("p", { class: "done-note" }, "Every run a bot finishes, everything it has ready for you, and every error, newest first. Kept 30 days.")),
    h("div", { class: "seg", role: "group", "aria-label": "How far back" }, DONE_RANGES.map(([k, label]) =>
      h("button", { type: "button", "aria-pressed": String(doneView.range === k), onclick: () => pick(k) }, label))));
  const d = doneView.data;
  if (!d) { panel.replaceChildren(head, h("p", { class: "none" }, doneView.error || "Loading\u2026")); return; }
  const items = [...d.runs.map((x) => ({ ...x, key: `r${x.id}` })), ...d.reports.map((x) => ({ ...x, key: `p${x.id}`, report: true }))]
    .sort((a, b) => b.ts - a.ts);
  const rooms = [...new Set(items.map((x) => x.group).filter(Boolean))].sort();
  if (doneView.room && !rooms.includes(doneView.room)) doneView.room = "";
  const chips = rooms.length > 1 ? h("ul", { class: "chips done-rooms", "aria-label": "Rooms" }, ["", ...rooms].map((g) =>
    h("li", {}, h("button", { type: "button", "aria-pressed": String(doneView.room === g), onclick: () => { doneView.room = g; renderDone(); } }, g || "All rooms")))) : null;
  const shown = items.filter((x) => !doneView.room || x.group === doneView.room);
  if (!shown.length) {
    panel.replaceChildren(...[head, chips, h("p", { class: "none" }, doneView.range === "today"
      ? "Nothing finished yet today. A bot shows up here each time it finishes a run or hits an error."
      : "Nothing finished in this time.")].filter(Boolean));
    return;
  }
  const count = (f) => shown.filter(f).length;
  const words = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const sum = h("p", { class: "done-sum" }, [
    words(count((x) => !x.report && x.status === "answered"), "run finished", "runs finished"),
    words(count((x) => !x.report && x.status === "needs_approval"), "ready for you", "ready for you"),
    words(count((x) => !x.report && x.status === "error"), "error", "errors"),
    words(count((x) => x.report), "report", "reports"),
  ].join(" \u00b7 "));
  const days = new Map();
  for (const x of shown) {
    const k = dayLabel(x.ts);
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(x);
  }
  panel.replaceChildren(...[head, chips, sum, ...[...days].map(([day, list]) => h("section", { class: "done-day" },
    h("h3", {}, day, h("span", {}, ` \u00b7 ${list.length}`)),
    h("ol", { class: "done-list" }, list.map(doneRow))))].filter(Boolean));
}
setInterval(() => { if (app.view === "done" && !document.hidden && Date.now() - doneView.at > 60_000) loadDone(); }, 15_000);

function renderConn() {
  const c = $("conn");
  c.classList.toggle("bad", app.failed && !app.demo);
  if (app.demo) c.textContent = "Simulated work";
  else if (app.failed) c.textContent = "Can't reach the server. Retrying.";
  else if (app.lastOk) {
    const stale = Date.now() - app.lastOk > REFRESH_MS * 2 + 5000;
    c.classList.toggle("stale", stale);
    c.textContent = stale ? "Updating..." : `Live, refreshed ${ago(app.lastOk)} ago`;
    if (stale) refresh();
  } else c.textContent = "Connecting";
}

function setView(view) {
  app.view = view;
  store.set(isPhone ? "hq-view-phone" : "hq-view", view);
  document.body.dataset.view = view;
  $("list-btn").setAttribute("aria-pressed", String(!isPhone && view === "list"));
  $("done-btn").setAttribute("aria-pressed", String(view === "done"));
  $("scene").hidden = view !== "3d";
  $("listview").hidden = view !== "list";
  $("doneview").hidden = view !== "done";
  if (view === "3d") { fitCamera(true); clockT.getDelta(); }
  if (view === "done") { renderDone(); loadDone(); }
  renderList();
  renderCard(); // its buttons depend on the view
  renderPhoneNav();
}

function render() {
  document.title = app.title;
  $("title").textContent = app.title;
  $("login-title").textContent = app.title;
  $("demo-btn").setAttribute("aria-pressed", String(app.demo));
  $("demo-btn").hidden = PREVIEW || demoSite;
  $("logout-btn").hidden = app.demo;

  const key = groupsOf(app.agents.filter((a) => !isSub(a))).map(([g, m]) => g + ":" + m.map((a) => a.id + "/" + a.system).join(",")).join("|")
    + "#" + boardRooms(); // a room's first board puts a screen on its wall
  if (key !== layoutKey) {
    layoutKey = key;
    rebuildOffice();
  }
  if (sign && sign.text !== app.title.toUpperCase()) drawSign();
  placeBots();
  $("empty").hidden = app.agents.length > 0 || app.demo || !app.lastOk;
  renderChips();
  renderFilters();
  renderTeam();
  renderUsage();
  renderMoney();
  drawTv();
  drawChiefScreen();
  updateServerLoad();
  if (moneyScreen) loadPanel(moneyView, () => "/api/money", demoMoney, 300_000, renderMoney); // the Money room's board
  renderActivity();
  renderCheckup();
  renderList();
  renderCard();
  renderConn();
  if (term.id) { renderTermHead(); markRunning(); }
}

// ======================================================================
// Data
// ======================================================================

let fetching = false;
async function refresh() {
  if (app.demo || fetching) return;
  fetching = true;
  try {
    const res = await fetch("/api/status", { credentials: "same-origin", cache: "no-store" });
    if (res.status === 401) { showLogin(); return; }
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if (app.demo) return; // simulation was switched on while waiting
    hideLogin();
    Object.assign(app, { title: data.title, agents: data.agents, events: data.events, lastOk: Date.now(), failed: false,
      limits: data.limits || {}, defaultLimit: data.defaultLimit || 0, overLimit: data.overLimit || {}, boards: data.boards || {},
      limitStops: new Set(Array.isArray(data.limitStops) ? data.limitStops : []) });
    render();
    drawBoardScreens();
    if (!$("chief").hidden || Date.now() - chiefView.at > 5 * 60_000 || whyOpen()) loadChief();
    openPendingAgent();
    if (push.state === "checking") checkPush().then(renderCheckup);
    if (Date.now() - pcState.at > 60_000) loadPc();
  } catch {
    app.failed = true;
    renderConn();
  } finally {
    fetching = false;
  }
}

// Signing in with Cloudflare Access: when the HQ sits behind Access and your email is on its list, the page asks for
// a device session with that login (POST /api/login/access) before it shows the password form. Once per page load,
// and not after Log out, so logging out still logs you out.
let accessTried = false;
async function tryAccess() {
  if (accessTried || app.demo) return false;
  accessTried = true;
  const res = await fetch("/api/login/access", { method: "POST", credentials: "same-origin" }).catch(() => null);
  if (res?.ok) return true;
  if (res?.status === 401) $("login-error").textContent = (await res.json().catch(() => ({}))).error || "";
  return false;
}
async function showLogin() {
  if (await tryAccess()) {
    refresh();
    return;
  }
  $("login").hidden = false;
  $("password").focus();
}
function hideLogin() { $("login").hidden = true; }

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("login-error");
  err.textContent = "";
  const res = await fetch("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: $("password").value }),
  }).catch(() => null);
  if (!res) { err.textContent = "Can't reach the server. Check your connection and try again."; return; }
  if (!res.ok) { err.textContent = (await res.json().catch(() => ({}))).error || "Login failed."; return; }
  $("password").value = "";
  await refresh();
});

$("logout-btn").addEventListener("click", async () => {
  accessTried = true; // show the password form, not an instant Access sign-in
  await fetch("/api/logout", { method: "POST" }).catch(() => null);
  closeTerminal();
  Object.assign(app, { agents: [], events: [], lastOk: 0 });
  render();
  showLogin();
});

// ---------- simulated work (runs only in your browser; nothing is sent) ----------

const DEMO = [
  ["Chief", "Office", "Claude Code"],
  ["GoodPicks model", "GoodPicks", "Python"],
  ["Claude Code: agent-hq", "Dev sessions", "Claude Code"],
  ["Claude Code: goodpicks", "Dev sessions", "Claude Code"],
  ["Codex: edgelab", "Dev sessions", "Codex"],
  ["CSE 546 helper", "School", "Claude"],
  ["CIS 481 notes", "School", "Claude"],
  ["Study audio", "School", "ElevenLabs"],
  ["SideChannel editor", "Acme Media", "Claude Code"],
  ["History writer", "Acme Media", "Grok"],
  ["History cover", "Acme Media", "Grok"],
  ["Thumbnail bot", "Acme Media", "Python"],
  ["Kalshi scanner", "Trading", "Python"],
  ["Odds engine", "Trading", "Python"],
  ["Inbox sorter", "Ops", "Grok"],
  ["Morning brief", "Ops", "Claude"],
  ["Ledger", "Ops", "Grok"],
  ["Job Hunter", "Career", "Claude Code"],
  ["Deadlines", "Career", "Python"],
];
const DEMO_MSG = {
  working: ["Using Edit: src/index.js", "Using Bash: npm test", "Using Read: README.md", "Drafting chapter 3", "Pulling today's forecasts", "Rendering clip 4 of 9"],
  needs_approval: ["Wants to use Bash: git push origin main", "Wants to use Write: public/app.js", "Wants to send 3 emails"],
  answered: ["Done, waiting for you", "Posted the daily pick", "Summary ready"],
  error: ["Turn stopped by an API error", "Rate limited by the API"],
  idle: ["Office check-in", "Session ended"],
};
// the GoodPicks room's board and Chief's tab in Simulate work (made-up numbers and players)
function demoBoard() {
  return {
    title: "GoodPicks model", updated: Date.now() - 40 * 60_000,
    headline: "Model v1.6.0 18-12-1, +4.2u (ROI +13.5%), CLV +1.8% on 26, 31 graded",
    tiles: [{ label: "1.6.0 props graded", value: "31 of 50", tone: "warn" }, { label: "CLV, engine 1.6.0", value: "+1.8% on 26", tone: "good" },
      { label: "Consensus paper", value: "14-11, CLV +0.9%", tone: "plain" }, { label: "Odds API credits", value: "212 left", tone: "plain" }],
    progress: { label: "Go-live checks", done: 2, of: 4 },
    lines: [{ t: "Tonight: a starting guard (Out): 33 min moved to 4 teammates", tone: "plain" },
      { t: "Paper: Skater A Over 2.5 shots +115", tone: "warn" }, { t: "Paper: Forward B Under 3.5 assists -105", tone: "warn" },
      { t: "Tuning NHL: not enough yet: 212 of 300 graded props", tone: "plain" }],
  };
}
// more boards for Simulate work: two rooms' worth, so a visitor sees boards take turns (made-up numbers)
function demoBoards() {
  const now = Date.now();
  return {
    trading: { title: "Kalshi scanner", room: "Trading", desk: "Kalshi scanner", updated: now - 12 * 60_000,
      headline: "Buy-NO ranges won 41 of 52 (79%), +2.6\u00a2 a contract after fees",
      tiles: [{ label: "Buy NO today", value: "3", tone: "good" }, { label: "Record", value: "41-11", tone: "plain" },
        { label: "Per contract", value: "+2.6\u00a2", tone: "good" }, { label: "Days tracked", value: "9", tone: "plain" }],
      lines: [{ t: "Today: NO on City A 64-65\u00b0 at 66\u00a2 (forecast 31%, priced 34%)", tone: "good" },
        { t: "Today: NO on City B 41-42\u00b0 at 71\u00a2 (forecast 22%, priced 28%)", tone: "good" },
        { t: "Read at 10:10 AM; the scanner never trades", tone: "plain" }] },
    "history-channel": { title: "History channel", room: "Acme Media", desk: "History writer", updated: now - 3 * 3600_000,
      headline: "Ep 3 The Bronze Age Collapse: pictures (3 of 5)",
      tiles: [{ label: "Episodes", value: "4", tone: "plain" }, { label: "Made", value: "2", tone: "plain" },
        { label: "Uploaded", value: "1", tone: "good" }, { label: "Waiting on you", value: "Ep 2", tone: "warn" }],
      progress: { label: "Ep 3", done: 3, of: 5 },
      lines: [{ t: "Ep 2 Sumer's first cities: made, watch it before upload", tone: "warn" },
        { t: "Ep 3 The Bronze Age Collapse: pictures", tone: "plain" }, { t: "Ep 1: uploaded privately", tone: "good" }] },
    "acme-inbox": { title: "Inbox", room: "Acme Media", desk: "Thumbnail bot", updated: now - 4 * 60_000,
      headline: "2 important unread; next: Team sync, today 3:00 PM",
      tiles: [{ label: "Unread", value: "37", tone: "plain" }, { label: "Important", value: "2", tone: "warn" },
        { label: "Next event", value: "3:00 PM", tone: "plain" }, { label: "Sorted today", value: "14", tone: "plain" }],
      lines: [{ t: "Sponsor: Rate card for January", tone: "warn" }, { t: "Editor: Cut 2 is up", tone: "warn" }] },
    deadlines: demoDeadlines(now),
  };
}
// the Career room's Deadlines board: made-up dates counted from today, like scripts/boards.py's
function demoDeadlines(now) {
  const on = (d) => new Date(now + d * 86400_000).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const row = (d, what) => ({ t: `${on(d)} (${d ? `in ${d}d` : "today"}): ${what}`, tone: d <= 3 ? "bad" : d <= 7 ? "warn" : "plain" });
  return { title: "Deadlines", room: "Career", desk: "Deadlines", updated: now - 9 * 60_000,
    headline: `Next: Conference abstract, ${on(1)} (tomorrow)`,
    tiles: [{ label: "Next deadline", value: "1 day", tone: "bad" }, { label: "Due in 7 days", value: "2", tone: "warn" },
      { label: "Due in 30 days", value: "4", tone: "plain" }, { label: "Overdue", value: "0", tone: "good" }],
    lines: [row(1, "Conference abstract"), row(5, "Apply: Acme Robotics, Software Engineering Intern"), row(19, "Scholarship portal closes"),
      { t: `${on(24)} (in 24d): Apply: Northwind Labs, ML Intern`, tone: "plain" }, { t: `${on(40)} (in 40d): Poster day`, tone: "plain" }] };
}
function demoChief() {
  const now = Date.now();
  return {
    brief: { id: 1, ts: now - 95 * 60_000, title: "Chief, evening brief",
      body: "**Needs you**\n- 3 picks waiting at the review gate\n- Conference abstract is due tomorrow\n- Acme Robotics application closes Dec 21: submit it, then mark it applied\n"
        + "- Odds engine has made no picks in 3 days while checking in: the odds feed looks empty\n\n"
        + "**I handled**\n- Restarted the Inbox sorter after a Gmail timeout at 9:42 AM\n\n"
        + "**Agents**\n- Career: green, 4 new matches\n- GoodPicks: green, model record updated, 2 paper picks tonight\n- Ops: green" },
    asks: [{ id: 2, q: "What broke today?", asked: now - 30 * 60_000, status: "answered", updated: now - 28 * 60_000,
      answer: "Only the **Inbox sorter**: Gmail timed out at 9:42 AM. I restarted it and it has checked in twice since. Nothing else is red." }],
  };
}
let demoTimer = null;
const pickOne = (list) => list[Math.floor(Math.random() * list.length)];
function demoStatus() {
  const r = Math.random();
  return r < 0.34 ? "working" : r < 0.42 ? "needs_approval" : r < 0.6 ? "answered" : r < 0.64 ? "error" : "idle";
}

function startDemo() {
  app.demo = true;
  hideLogin();
  if (term.id) closeTerminal();
  const now = Date.now();
  if (app.title === "Agent HQ") app.title = "Agent HQ";
  app.agents = DEMO.map(([name, group, system], i) => {
    const status = demoStatus();
    const message = pickOne(DEMO_MSG[status]);
    const updatedAt = now - Math.random() * 3.6e6;
    const code = system === "Claude Code" || system === "Codex";
    const detail = code
      ? { folder: `C:\\Users\\you\\${name.split(": ")[1] ?? "project"}`, session: Math.random().toString(16).slice(2, 10), mode: "default",
          app: ["VS Code", "Terminal", "VS Code terminal"][i % 3], steps: [{ t: updatedAt, s: status, m: message }] }
      : { note: "Runs on a schedule and checks in after each run", steps: [{ t: updatedAt, s: status, m: message }] };
    return { id: `demo-${i}`, name, group, system, status, state: status, message, updatedAt, detail };
  });
  // Chief and Job Hunter are scheduled bots that run on Claude Code (scripts/bot.py), not live sessions
  const chiefDesk = app.agents.find((a) => a.name === "Chief");
  if (chiefDesk) Object.assign(chiefDesk.detail, { schedule: "Every day at 8:40 AM and 9:10 PM", nextRun: Date.now() + 9 * 3600_000 });
  const hunter = app.agents.find((a) => a.name === "Job Hunter");
  if (hunter) {
    hunter.detail.lastReport = { id: DEMO_REPORT.id, t: DEMO_REPORT.ts, title: DEMO_REPORT.title };
    hunter.detail.schedule = "Weekdays at 8:12 AM";
    hunter.detail.nextRun = Date.now() + 20 * 3600_000;
    // a bot that's waiting on you, with what it's waiting on (made-up companies)
    Object.assign(hunter, { status: "needs_approval", state: "needs_approval", message: "Acme Robotics closes Dec 21 (in 5 days), still drafted" });
    hunter.detail.hold = true;
    hunter.detail.ask = {
      do: "Submit these yourself, then mark them applied in the job tracker.",
      items: [
        { t: "Acme Robotics: Software Engineering Intern", s: "Closes Dec 21 (in 5 days), fit 88", u: "https://example.com/jobs/acme", a: "applied", k: "a1c3e5f7a9b0c2d4" },
        { t: "Northwind Labs: ML Intern", s: "Closes Jan 9 (in 24 days), fit 81", u: "https://example.com/jobs/northwind", a: "applied", k: "b2d4f6a8c0e1f3a5" },
        { t: "Contoso Security: SOC Analyst Intern", s: "No deadline stated, fit 76", a: "applied", k: "c3e5a7b9d1f2a4b6" },
      ],
      link: { t: "Open the Acme Robotics posting", u: "https://example.com/jobs/acme" },
    };
    // its new matches, each with Draft application (the Applications bot keeps this list on its card)
    hunter.detail.side = { title: "New matches", more: 14, items: [
      { t: "Fabrikam: Security Engineering Intern, Summer 2027", s: "High fit, found Dec 21", u: "https://example.com/jobs/fabrikam", a: "draft", k: "d4f6b8c0e2a3b5c7" },
      { t: "Tailspin AI: Machine Learning Intern", s: "High fit, found Dec 21, closes Jan 15", u: "https://example.com/jobs/tailspin", a: "draft", k: "e5a7c9d1f3b4c6d8" },
      { t: "Woodgrove Bank: Software Engineer Intern", s: "Medium fit, found Dec 20", u: "https://example.com/jobs/woodgrove", a: "draft", k: "f6b8d0e2a4c5d7e9" },
    ] };
  }
  // the Deadlines desk: a deadline 2 days out or less waits on you (a phone alert a day as it counts down)
  const deadlines = app.agents.find((a) => a.name === "Deadlines");
  if (deadlines) {
    Object.assign(deadlines, { status: "needs_approval", state: "needs_approval", message: "Conference abstract is due tomorrow" });
    Object.assign(deadlines.detail, { hold: true, schedule: "Every 30 minutes", nextRun: now + 21 * 60_000,
      note: "Reads your dates and the job tracker every 30 minutes" });
    deadlines.detail.ask = { do: "Finish it, then tell Chief it's done.",
      items: [{ t: "Conference abstract", s: `Due tomorrow (${new Date(now + 86400_000).toLocaleDateString("en-US", { month: "short", day: "numeric" })})` }] };
  }
  // a bot partway through a run: its card shows which step (My Channel sends these)
  const cover = app.agents.find((a) => a.name === "History cover");
  if (cover) {
    Object.assign(cover, { status: "working", state: "working", message: "Ep 4: rendering video 60% (3/5)" });
    cover.detail.progress = { step: 3, of: 5, label: "Rendering video", pct: 60 };
  }
  // a bot that stopped with an error: its card and the Inbox offer "Why did it fail?"
  const thumbs = app.agents.find((a) => a.name === "Thumbnail bot");
  if (thumbs) Object.assign(thumbs, { status: "error", state: "error", message: "Stopped: the image API answered 429 Too Many Requests" });
  // a bot that keeps running and checking in but has made nothing for 3 days (the Inbox flags it)
  const odds = app.agents.find((a) => a.name === "Odds engine");
  if (odds) odds.detail.output = { what: "picks", days: 2, last: 0, at: now - 3.2 * 86400_000, since: now - 30 * 86400_000 };
  // a bot waiting on you with files on your PC (Open and Show in folder)
  const writer = app.agents.find((a) => a.name === "History writer");
  if (writer) {
    Object.assign(writer, { status: "needs_approval", state: "needs_approval", message: "Ep 3 is ready for you to watch" });
    writer.detail.hold = true;
    writer.detail.ask = {
      do: 'Watch "The Lost Fleet | Episode 3", then check its thumbnail and description.',
      items: [
        { t: "The video, about 12 min", s: "C:\\Users\\you\\Documents\\history\\ep03\\out\\final.mp4" },
        { t: "Thumbnail", s: "C:\\Users\\you\\Documents\\history\\ep03\\out\\thumbnail.jpg" },
      ],
    };
  }
  app.events = [];
  app.limits = { [app.agents[0].id]: 2, [app.agents[1].id]: 5 };
  app.defaultLimit = 0;
  app.overLimit = { [app.agents[0].id]: { spent: 2.16, limit: 2 } };
  app.limitStops = new Set();
  pcState.last = { off: Date.now() - 150 * 60_000, on: Date.now() - 81 * 60_000, why: "It was shut down from the Start menu, signed in as you." };
  pcState.health = { t: Date.now() - 40 * 60_000, known: 0, items: [
    { k: "demo:dev", s: "USB Composite Device has no driver installed (Windows code 28)." },
    { k: "demo:reboot", s: "A Windows update is waiting for a restart. Windows may restart the PC by itself, which stops your bots: restart it when they're idle." }] };
  // the first session is busy and has handed work to two subagents
  Object.assign(app.agents[0], { status: "working", state: "working", message: "Using Agent: Map how hooks are parsed" });
  demoSubs = 0;
  addDemoSub(app.agents[0], "Explore", "Find where hooks are parsed");
  addDemoSub(app.agents[0], "Plan", "Plan the subagent robots");
  app.boards = { goodpicks: demoBoard(), ...demoBoards() };
  chiefView.data = demoChief();
  chiefView.key = "";
  renderChief();
  renderChiefSlot();
  render();
  drawBoardScreens();
  if ((PREVIEW || demoSite) && !isPhone) {
    // show the robot card right away in the hosted preview
    setTimeout(() => {
      const a = app.agents[0];
      if (a && !app.selected) select(a.id, true, true);
      if (a && !term.id) openTerminal(a.id);
    }, 1200);
  }
  clearInterval(demoTimer);
  demoTimer = setInterval(() => {
    const a = pickOne(app.agents.filter((x) => !isSub(x)));
    const status = demoStatus();
    if (status === a.status) return;
    Object.assign(a, { status, state: status, message: pickOne(DEMO_MSG[status]), updatedAt: Date.now() });
    a.detail.steps = [{ t: a.updatedAt, s: status, m: a.message }, ...a.detail.steps].slice(0, 15);
    app.events = [{ agentId: a.id, name: a.name, status, message: a.message, ts: Date.now() }, ...app.events].slice(0, 60);
    render();
  }, 2200);
  clearInterval(subTimer);
  subTimer = setInterval(stepDemoSubs, 3000);
  clearInterval(betTimer);
  betTimer = setInterval(demoBet, 45_000);
  setTimeout(demoBet, 8000);
}

// ---------- simulated subagents ----------
const DEMO_TASKS = [
  ["Explore", "Find where hooks are parsed", "Found it in src/index.js, checkin()"],
  ["Explore", "List files that use the token", "3 files use HQ_TOKEN"],
  ["Plan", "Plan the subagent robots", "5-step plan ready"],
  ["general-purpose", "Check tests still pass", "All tests pass"],
  ["code-reviewer", "Review the last change", "No problems found"],
  ["caveman:cavecrew-investigator", "Find every TODO in this repo", "No TODOs found"],
];
let subTimer = null;
let demoSubs = 0;
function addDemoSub(parent, type, task) {
  const now = Date.now();
  const message = `Task: ${task}`;
  app.agents.push({
    id: `demo-sub-${++demoSubs}`, name: `${type.split(":").pop()} (subagent)`, group: parent.group, system: parent.system,
    status: "working", state: "working", message, updatedAt: now,
    detail: { kind: "subagent", parent: parent.id, parentName: parent.name, type, task, steps: [{ t: now, s: "working", m: message }] },
  });
}
function stepDemoSubs() {
  const now = Date.now();
  let changed = false;
  for (const a of app.agents.filter(isSub)) {
    const age = now - a.updatedAt;
    if (a.status === "working" && age > 7000) {
      const report = DEMO_TASKS.find((x) => x[1] === a.detail.task)?.[2] ?? "Done";
      Object.assign(a, { status: "answered", state: "answered", message: `Finished: ${report}`, updatedAt: now });
      a.detail.report = report;
      a.detail.steps = [{ t: now, s: "answered", m: a.message }, ...a.detail.steps];
      changed = true;
    } else if (a.status === "answered" && age > 6000) {
      app.agents = app.agents.filter((x) => x !== a);
      if (app.selected === a.id) app.selected = a.detail.parent;
      changed = true;
    }
  }
  const parents = app.agents.filter((x) => !isSub(x) && x.system === "Claude Code" && x.status === "working");
  if (app.agents.filter(isSub).length < 4 && parents.length && Math.random() < 0.6) {
    const [type, task] = pickOne(DEMO_TASKS);
    addDemoSub(pickOne(parents), type, task);
    changed = true;
  }
  if (changed) render();
}

// ---------- simulated terminal lines ----------
const DEMO_TERM = {
  code: [
    { k: "prompt", t: "Add a Home button and a live terminal to the HQ" },
    { k: "say", t: "I'll start by finding where the camera zooms in on a robot." },
    { k: "tool", t: "Grep: focusOn in public/app.js" }, { k: "ok", t: "41ms" },
    { k: "tool", t: "Read: agent-hq/public/app.js" }, { k: "ok", t: "12ms" },
    { k: "say", t: "focusOn() flies the camera to one robot, but nothing flies it back.\nI'll add a homeView() and a Home button." },
    { k: "todo", t: "[x] Find the camera code\n[>] Add the Home button\n[ ] Add the terminal panel" },
    { k: "sub" },
    { k: "tool", t: "Edit: agent-hq/public/app.js (+24 -3)" }, { k: "ok", t: "8ms" },
    { k: "tool", t: "Bash: node --check public/app.js" }, { k: "ok", t: "0.4s" },
    { k: "tool", t: "Bash: npm test" }, { k: "fail", t: "Exit code 1\nAssertionError: expected 8 lines, got 7" },
    { k: "say", t: "One test still expected the old line count. Fixing it." },
    { k: "tool", t: "Edit: agent-hq/test/smoke.mjs (+1 -1)" }, { k: "ok", t: "6ms" },
    { k: "tool", t: "Bash: npm test" }, { k: "ok", t: "2.3s" },
    { k: "ask", t: "Bash: git push origin main" },
    { k: "say", t: "Done. The Home button and the terminal are in, and all tests pass." },
    { k: "stop", t: "" },
  ],
  bot: [
    { k: "note", t: "Run started" },
    { k: "say", t: "Pulling today's forecasts and market prices." },
    { k: "tool", t: "WebFetch: https://api.weather.gov/gridpoints/OKX/33,35/forecast" }, { k: "ok", t: "0.6s" },
    { k: "tool", t: "Bash: python scan.py --market KXHIGHNY" }, { k: "ok", t: "3.1s" },
    { k: "say", t: "Best edge today: NYC high 41-42 at 38 cents (model says 47%)." },
    { k: "stop", t: "Finished (4 turns, 1.2 min)" },
  ],
  sub: [
    { k: "start", t: "" },
    { k: "tool", t: "Grep: hook_event_name in src" }, { k: "ok", t: "35ms" },
    { k: "tool", t: "Read: agent-hq/src/index.js" }, { k: "ok", t: "9ms" },
    { k: "say", t: "Found it: checkin() in src/index.js reads hook_event_name and maps it with HOOK_MAP." },
    { k: "stop", t: "Finished" },
  ],
};
let demoLineId = 0;
function demoTerminal() {
  const a = termAgent();
  const kind = !a ? "bot" : isSub(a) ? "sub" : a.system === "Claude Code" || a.system === "Codex" ? "code" : "bot";
  const script = DEMO_TERM[kind];
  const lines = [];
  const take = () => {
    const step = script[term.demoStep++ % script.length];
    const l = { id: ++demoLineId, ts: Date.now(), k: step.k, t: step.t ?? "" };
    if (step.k === "start" && a) l.t = `Task: ${a.detail.task ?? "Look around"}`;
    if (step.k === "sub") {
      const sub = app.agents.find((x) => isSub(x) && x.detail.parent === a?.id);
      if (!sub) return;
      Object.assign(l, { t: `${nameOf(sub)} started: ${sub.detail.task}`, ref: sub.id });
    }
    if (step.k === "tool") term.demoRef = l.ref = `d${l.id}`;
    if (step.k === "ok" || step.k === "fail") l.ref = term.demoRef;
    lines.push(l);
  };
  if (!term.loaded) {
    for (let i = 0; i < (kind === "code" ? 12 : 4); i++) take();
    lines.forEach((l, i) => { l.ts = Date.now() - (lines.length - i) * 6000; });
  } else take();
  term.loaded = true;
  addTermLines(lines);
  renderTermFoot();
}

function stopDemo() {
  if (demoSite) return; // the public demo has nothing real to go back to
  app.demo = false;
  closeTerminal();
  clearInterval(demoTimer);
  clearInterval(subTimer);
  clearInterval(betTimer);
  Object.assign(app, { agents: [], events: [], lastOk: 0, failed: false, limitStops: new Set() });
  Object.assign(pcState, { last: null, health: null, at: 0 }); // the simulation's PC lines go; the real ones are asked for again
  render();
  refresh();
}

$("demo-btn").addEventListener("click", () => (app.demo ? stopDemo() : startDemo()));
document.querySelectorAll("[data-demo-on]").forEach((b) => b.addEventListener("click", startDemo));

// ---------- Chief: ask your right-hand agent, read its latest brief ----------
// A question goes to POST /api/chief/ask; the PC's "AgentHQ - Chief asks" task answers it (at once when the PC is
// reachable, otherwise on its 15-minute check), and the answer appears here and as a phone alert.

async function loadChief(force = false) {
  if (app.demo || (!force && Date.now() - chiefView.at < 20_000)) return;
  chiefView.at = Date.now();
  try {
    const res = await fetch("/api/chief", { credentials: "same-origin", cache: "no-store" });
    if (res.status === 401) return showLogin();
    if (!res.ok) throw new Error(String(res.status));
    chiefView.data = await res.json();
    chiefView.error = "";
  } catch {
    chiefView.error = "Couldn't load Chief's answers. Check your connection.";
  }
  renderChief();
  renderChiefSlot();
  drawTv();
  drawChiefScreen();
  renderCard(); // a "Why did it fail?" answer shows on the bot's card
  renderCheckup();
}

const ASK_STATE = { waiting: ["Waiting", "needs_approval"], working: ["Working on it", "working"], answered: ["Answered", "answered"] };
function renderChief() {
  const panel = $("chief");
  if (!panel) return;
  if (!$("chief-form")) {  // built once, so a refresh never wipes what you're typing
    const q = h("textarea", { id: "chief-q", rows: "3", maxlength: "1000", placeholder: "Ask Chief anything about your agents: what broke, what's waiting, what to do next", "aria-label": "Your question for Chief" });
    const send = h("button", { type: "submit", class: "btn btn-solid", id: "chief-send" }, "Ask Chief");
    const form = h("form", { id: "chief-form", class: "push-box chief-ask", onsubmit: (e) => { e.preventDefault(); askChief(); } },
      h("h3", {}, h("span", { class: "dot", color: "#a78bfa" }), "Ask Chief"),
      h("p", {}, "Chief reads every desk, runs and restarts bots, and hands work to the project agents. It never ships, sends, applies or bets."),
      q, h("div", { class: "actions" }, send), h("p", { class: "push-note", id: "chief-note", hidden: true }));
    q.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); askChief(); } });
    panel.replaceChildren(form, h("div", { id: "chief-list" }));
  }
  const d = chiefView.data;
  const key = JSON.stringify([d, chiefView.error, Math.floor(Date.now() / 60_000)]);
  if (key === chiefView.key) return;
  chiefView.key = key;
  const asks = d?.asks || [];
  const brief = d?.brief;
  $("chief-list").replaceChildren(...[
    chiefView.error ? h("p", { class: "push-box" }, chiefView.error) : null,
    asks.length ? h("ul", { class: "chief-asks" }, asks.map((a) => {
      const [label, st] = ASK_STATE[a.status] || ASK_STATE.waiting;
      return h("li", { class: "chief-q" },
        h("p", { class: "chief-q-head" }, h("span", { class: "dot", color: STATES[st].hex }), h("b", {}, label), ` \u00b7 asked ${ago(a.asked)} ago`),
        h("p", { class: "chief-q-text" }, a.q),
        a.answer ? h("div", { class: "md chief-a" }, renderMarkdown(a.answer)) : null);
    })) : h("p", { class: "push-box" }, "No questions yet. Ask one above."),
    h("section", { class: "push-box chief-brief" },
      h("h3", {}, "Latest brief", brief ? h("span", { class: "on-tag" }, `${ago(brief.ts)} ago`) : null),
      brief ? h("div", { class: "md" }, renderMarkdown(brief.body)) : h("p", {}, "Chief hasn't written a brief yet (8:40 AM and 9:10 PM).")),
  ].filter(Boolean));
}

// "Why did it fail?" (Dec 21 2026): one click asks Chief about this bot. The HQ writes the question from the bot's
// desk (POST /api/chief/ask {why, kind}); Chief reads its log and answers with the likely cause and the fix, which
// shows on the bot's card and comes to your phone. kind "empty": a bot that keeps running but has made nothing.
const whyState = { busy: "", note: "", id: "" };
const whyKind = (a) => (isSub(a) ? "" : stateOf(a) === "error" ? "error" : noOutput(a) ? "empty" : "");
const whyAsk = (a) => (chiefView.data?.asks || []).find((q) => q.agent_id === a.id && Date.now() - q.asked < 86400_000) || null;
const whyOpen = () => (chiefView.data?.asks || []).some((q) => q.agent_id && q.status !== "answered");
const whyKey = () => [whyState.busy, (chiefView.data?.asks || []).filter((q) => q.agent_id).map((q) => `${q.id}:${q.status}`)];
function whyButton(a, kind) {
  const q = whyAsk(a);
  const looking = (q && q.status !== "answered") || whyState.busy === a.id;
  return h("button", { type: "button", class: "btn", disabled: looking ? "" : null,
    title: "Chief reads this bot's log and tells you the likely cause and the fix. It may restart the bot; anything else, it tells you what to do.",
    onclick: () => askWhy(a, kind) }, looking ? "Chief is looking\u2026" : kind === "empty" ? "Why nothing lately?" : "Why did it fail?");
}
function whyBox(a) {
  const q = whyAsk(a);
  const note = whyState.id === a.id && whyState.note ? h("p", { class: "hint warn", role: "status" }, whyState.note) : null;
  if (!q) return note;
  const [label, st] = ASK_STATE[q.status] || ASK_STATE.waiting;
  return h("section", { class: "why" },
    h("h3", {}, h("span", { class: "dot", color: STATES[st].hex }), "Chief on this", h("span", { class: "on-tag" }, `${label}, ${ago(q.updated || q.asked)} ago`)),
    q.answer ? h("div", { class: "md" }, renderMarkdown(q.answer))
      : h("p", {}, "Reading its log. The answer lands here and on your phone."), note);
}
async function askWhy(a, kind = "error") {
  if (whyState.busy) return;
  Object.assign(whyState, { busy: a.id, id: a.id, note: "" });
  renderCard();
  renderCheckup();
  try {
    if (app.demo) { // simulated: a canned answer a moment later
      const q = { id: Date.now(), agent_id: a.id, q: `Why did ${a.name} fail?`, asked: Date.now(), updated: Date.now(), status: "working", answer: "" };
      chiefView.data = { ...chiefView.data, asks: [q, ...(chiefView.data?.asks || [])] };
      setTimeout(() => {
        Object.assign(q, { status: "answered", updated: Date.now(), answer: kind === "empty"
          ? "**Likely cause:** its odds feed came back empty for 3 days (the free plan's monthly quota ran out).\n\n**Fix:** nothing to restart. It picks up again when the quota resets on the 1st, or raise the plan.\n\n*Simulated: in the live HQ Chief reads the bot's real log.*"
          : "**Likely cause:** the API rate-limited it at 9:41 AM and the run gave up after 3 tries.\n\n**Fix:** I restarted it; it checked in fine at 9:58 AM. If it happens again, space out its 9:40 run.\n\n*Simulated: in the live HQ Chief reads the bot's real log.*" });
        chiefView.key = "";
        renderChief();
        renderCard();
        renderCheckup();
      }, 2500);
      return;
    }
    const res = await fetch("/api/chief/ask", { method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ why: a.id, kind }) });
    const out = await res.json().catch(() => ({}));
    if (res.status === 401) showLogin();
    whyState.note = res.ok ? (out.started ? "" : out.note || "") : out.error || "That didn't send.";
  } catch {
    whyState.note = "Couldn't reach the HQ. Try again in a moment.";
  } finally {
    whyState.busy = "";
    chiefView.at = 0;
    await loadChief(true);
    renderCard();
    renderCheckup();
  }
}

async function askChief() {
  const box = $("chief-q");
  const q = box.value.trim();
  const note = $("chief-note");
  if (!q || chiefView.sending) return;
  if (app.demo) { // simulated: a canned answer a moment later
    const asks = chiefView.data?.asks || [];
    const a = { id: Date.now(), q, asked: Date.now(), status: "working", answer: "" };
    chiefView.data = { ...chiefView.data, asks: [a, ...asks] };
    box.value = "";
    note.textContent = "Simulated: Chief is on it.";
    note.hidden = false;
    renderChief();
    setTimeout(() => {
      Object.assign(a, { status: "answered", answer: "In the live HQ, Chief reads every desk and answers here (and on your phone). This demo's agents are simulated, so this answer is too." });
      chiefView.key = "";
      renderChief();
    }, 2500);
    return;
  }
  chiefView.sending = true;
  $("chief-send").setAttribute("aria-disabled", "true");
  try {
    const res = await fetch("/api/chief/ask", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ q }) });
    const out = await res.json().catch(() => ({}));
    if (res.status === 401) showLogin();
    note.textContent = res.ok ? out.note : out.error || "That didn't send.";
    if (res.ok) box.value = "";
  } catch {
    note.textContent = "Couldn't reach the HQ. Your question is still in the box.";
  } finally {
    note.hidden = false;
    chiefView.sending = false;
    $("chief-send").removeAttribute("aria-disabled");
    loadChief(true);
  }
}

// in the Inbox: what Chief's latest brief says needs you
function renderChiefSlot() {
  const slot = $("chief-slot");
  if (!slot) return;
  const brief = chiefView.data?.brief;
  const open = (chiefView.data?.asks || []).filter((a) => a.status !== "answered").length;
  if (!brief && !open) return slot.replaceChildren();
  slot.replaceChildren(h("section", { class: "push-box" },
    h("h3", {}, h("span", { class: "dot", color: "#a78bfa" }), "Chief", brief ? h("span", { class: "on-tag" }, `brief ${ago(brief.ts)} ago`) : null),
    brief ? h("ul", { class: "chief-lines" }, (briefLines(brief.body, 4).length ? briefLines(brief.body, 4) : ["Nothing needs you"]).map((l) => h("li", {}, l))) : null,
    open ? h("p", {}, `${open} question${open === 1 ? "" : "s"} waiting for an answer.`) : null,
    h("div", { class: "actions" }, h("button", { type: "button", class: "btn", onclick: () => openTab("tab-chief") }, "Open Chief"))));
}

// ---------- the public demo site ----------
// A deployment with DEMO=true (wrangler.demo.jsonc) answers /api/mode with {demo: true}. The page then runs
// Simulate work for good: no login, no PowerShell, no Approvals, no real data, a banner saying so, and a link to the
// source. The Worker refuses every other /api/ route there.
async function siteMode() {
  try {
    const res = await fetch("/api/mode", { cache: "no-store" });
    return res.ok ? await res.json() : {};
  } catch {
    return {};
  }
}
function enterDemoSite(m) {
  demoSite = true;
  document.body.classList.add("demo-site");
  const repo = typeof m.repo === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(m.repo) ? m.repo : "";
  document.body.prepend(h("div", { class: "demo-banner", role: "note" },
    h("b", {}, "Live demo. "), "Every agent here is simulated: click a robot, open its terminal, ask Chief, try the tabs.",
    repo ? [" ", h("a", { href: repo, target: "_blank", rel: "noopener noreferrer" }, "Source on GitHub \u2197")] : null));
  startDemo();
}

// ---------- tabs, theme, view, keys ----------

// Inbox, Team, Chief and Stats; Stats switches between Usage, Activity and Money. The old tab ids still work
// (?tab=money, a click on the Money board), and the panel remembers the last tab.
const TOP_TABS = ["tab-checkup", "tab-team", "tab-chief", "tab-stats"];
const STAT_TABS = ["tab-usage", "tab-activity", "tab-money"];
let topTab = "tab-checkup";
let statTab = STAT_TABS.includes(store.get("hq-stat-tab", "")) ? store.get("hq-stat-tab", "") : "tab-usage";
function showTab(id, toPanel = false, load = true) {
  if (STAT_TABS.includes(id)) {
    statTab = id;
    store.set("hq-stat-tab", id);
    id = "tab-stats";
  }
  if (!TOP_TABS.includes(id)) return;
  topTab = id;
  store.set("hq-tab", id);
  for (const t of TOP_TABS) {
    const on = t === id;
    $(t).setAttribute("aria-selected", String(on));
    $($(t).getAttribute("aria-controls")).hidden = !on;
  }
  for (const t of STAT_TABS) {
    const on = t === statTab;
    $(t).setAttribute("aria-selected", String(on));
    $($(t).getAttribute("aria-controls")).hidden = !on;
  }
  $("filters").hidden = id !== "tab-team";
  $("find-row").hidden = id !== "tab-team";
  if (id === "tab-stats" && statTab === "tab-usage") renderUsage();
  if (id === "tab-stats" && statTab === "tab-money") renderMoney();
  if (id === "tab-stats" && statTab === "tab-activity") renderActivity();
  if (id === "tab-checkup") renderReview();
  if (id === "tab-chief") { renderChief(); if (load) loadChief(true); }
  if (isPhone && toPanel && app.view !== "list") setView("list"); // on a phone the panel is its own page
  renderPhoneNav();
}
for (const t of [...TOP_TABS, ...STAT_TABS]) $(t).addEventListener("click", () => showTab(t, true));
$("needs-btn").addEventListener("click", () => {
  showTab("tab-checkup", true);
  if (app.selected) select(null);
  if (isPhone) window.scrollTo(0, 0);
});

// phones: Inbox, Team, Office, Chief and Stats along the bottom
function renderPhoneNav() {
  const cur = app.view === "3d" ? "office" : app.view === "list" ? topTab : "";
  for (const b of document.querySelectorAll(".phone-nav [data-go]")) b.setAttribute("aria-current", b.dataset.go === cur ? "page" : "false");
}
document.querySelectorAll(".phone-nav [data-go]").forEach((b) => b.addEventListener("click", () => {
  if (app.selected) select(null);
  if (b.dataset.go === "office") setView("3d");
  else {
    showTab(b.dataset.go);
    if (app.view !== "list") setView("list");
  }
  window.scrollTo(0, 0);
  renderPhoneNav();
}));

// the menu closes after you pick something, or when you click anywhere else
const menu = $("menu");
menu.addEventListener("click", (e) => { if (e.target.closest("button, a") && !e.target.closest("[data-theme-btn]")) menu.open = false; });
document.addEventListener("click", (e) => { if (menu.open && !menu.contains(e.target)) menu.open = false; });
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !menu.open) return;
  e.stopPropagation(); // Esc closes the menu, nothing else
  menu.open = false;
  menu.querySelector("summary").focus();
}, true);

document.querySelectorAll("[data-theme-btn]").forEach((b) =>
  b.addEventListener("click", () => {
    app.theme = b.dataset.themeBtn;
    store.set("hq-theme", app.theme);
    applyTheme();
  })
);

$("list-btn").addEventListener("click", () => setView(app.view === "list" ? "3d" : "list"));
$("office-btn").addEventListener("click", () => setView("3d"));
$("stopall-btn").addEventListener("click", openStopAll);
$("done-btn").addEventListener("click", () => setView(app.view === "done" ? "3d" : "done"));

$("home-btn").addEventListener("click", goHome);
$("boards-btn").addEventListener("click", (e) => nextBoard(e.shiftKey ? -1 : 1));
// B / Shift+B: the next or previous board; arrow keys: slide the view. Only when the page itself has focus (not a
// text box, the terminal, PowerShell or the side panel), so typing and the panel's own keys are untouched.
document.addEventListener("keydown", (e) => {
  const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
  if (!(e.key in arrows) && e.key.toLowerCase() !== "b") return;
  if (e.ctrlKey || e.metaKey || e.altKey || app.view !== "3d" || !$("login").hidden || $("report").open) return;
  const el = document.activeElement;
  if (el && el !== document.body && !$("scene").contains(el)) return;
  if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
  e.preventDefault();
  if (e.key in arrows) slideView(...arrows[e.key]);
  else nextBoard(e.shiftKey ? -1 : 1);
});
// Find a bot: / (anywhere but a text box) jumps to the Find box; typing narrows the Team list (or the list
// view); Enter opens the first match and flies to it; Esc clears it.
const findBox = $("find");
findBox.addEventListener("input", () => {
  app.find = findBox.value.trim().toLowerCase();
  renderTeam();
  renderList();
});
findBox.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    const first = visibleAgents().find((a) => !isSub(a)) || visibleAgents()[0];
    if (first) select(first.id, app.view === "3d", true);
  } else if (e.key === "Escape") {
    e.stopPropagation();
    findBox.value = "";
    app.find = "";
    findBox.blur();
    renderTeam();
    renderList();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || !$("login").hidden || $("report").open) return;
  const el = document.activeElement;
  if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return; // typing a slash
  if ($("shell").contains(el) || (term.id && $("term").contains(el))) return; // PowerShell and the terminal get it
  e.preventDefault();
  if ($("tab-team").getAttribute("aria-selected") !== "true" && app.view !== "list") $("tab-team").click();
  findBox.focus();
  findBox.select();
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !$("login").hidden || $("report").open) return; // an open report closes itself
  if ($("shell").contains(document.activeElement)) return; // Esc belongs to PowerShell
  if (term.id && $("term").contains(document.activeElement)) { closeTerminal(); return; }
  if (app.selected || homeShown) goHome();
});

if (document.fonts?.ready) document.fonts.ready.then(drawSign);

// ---------- start ----------

applyTheme();
renderLegend();
showTab(store.get("hq-tab", "tab-checkup"), false, false); // Chief's answers load with the first refresh
if (topTab !== store.get("hq-tab", topTab)) showTab("tab-checkup", false, false);
setView(app.view === "list" || app.view === "done" ? app.view : "3d");
render();
siteMode().then((m) => {
  if (m.demo) enterDemoSite(m);
  else if (app.demo) startDemo();
  else refresh();
});
// Refresh clock in a worker (browsers throttle page timers in background windows); plain timer as a fallback
let fallbackClock = null;
const useFallbackClock = () => { if (!fallbackClock) fallbackClock = setInterval(refresh, REFRESH_MS); };
try {
  const clockWorker = new Worker("tick.js");
  clockWorker.onmessage = () => refresh();
  clockWorker.onerror = useFallbackClock;
  clockWorker.postMessage(REFRESH_MS);
} catch {
  useFallbackClock();
}
const wake = () => { if (!document.hidden) { refresh(); tickTimes(); renderConn(); pollTerminal(); } };
document.addEventListener("visibilitychange", wake);
window.addEventListener("focus", wake);
window.addEventListener("pageshow", wake);
phoneMQ.addEventListener("change", (e) => {
  isPhone = e.matches;
  document.body.classList.toggle("phone", isPhone);
  setView(store.get(isPhone ? "hq-view-phone" : "hq-view", isPhone ? "list" : "3d"));
  renderCard();
});
setInterval(() => { renderConn(); tickTimes(); }, 1000);
