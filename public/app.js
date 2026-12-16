// Agent HQ — a neon 3D office for your AI agents.
// Each agent is a robot. Busy robots sit at their department desk; idle ones rest in the break room.
// Reads /api/status every 15 s.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

const STATES = {
  working: { label: "Working", verb: "started working", hex: "#22c55e" },
  needs_approval: { label: "Needs approval", verb: "needs approval", hex: "#f59e0b" },
  answered: { label: "Answered", verb: "answered", hex: "#14b8a6" },
  error: { label: "Error", verb: "hit an error", hex: "#ef4444" },
  idle: { label: "Idle", verb: "went idle", hex: "#9ca3af" },
  no_update: { label: "No update", verb: "stopped updating", hex: "#4b5563" },
};
const ORDER = Object.keys(STATES);
const RESTING = new Set(["idle", "no_update"]); // these robots wait in the break room
const ROOM_COLORS = ["#14b8a6", "#f97316", "#6366f1", "#eab308", "#ec4899", "#3b82f6", "#22c55e", "#a855f7"];
const SYSTEM_COLORS = { "claude code": "#fb923c", claude: "#f5c9a3", codex: "#4ade80", gemini: "#8ab4f8", grok: "#e5e7eb", python: "#93c5fd", elevenlabs: "#c4b5fd" };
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

const THEMES = {
  night: { bg: 0x05070d, floor: 0x0a1428, grid: 0x183056, wall: 0x0b1832, hemi: 0.55, sun: 0.7, bloom: 0.75, mix: 0.7, neon: 0x38bdf8, neonI: 2.6 },
  day: { bg: 0xdfe6ef, floor: 0xc6d0dc, grid: 0xaebbcc, wall: 0x9db0c8, hemi: 1.25, sun: 1.7, bloom: 0.1, mix: -0.45, neon: 0x0ea5e9, neonI: 1.2 },
  office: { bg: 0x11161d, floor: 0x2a313b, grid: 0x394350, wall: 0x353e4b, hemi: 1.05, sun: 1.15, bloom: 0.3, mix: 0.35, neon: 0xf1f5f9, neonI: 1.6 },
};

const REFRESH_MS = 15_000;
const PREVIEW = window.HQ_PREVIEW === true; // set only by the hosted demo preview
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

const hash = location.hash.slice(1);
const app = {
  title: "Agent HQ",
  agents: [],
  events: [],
  demo: PREVIEW || new URLSearchParams(location.search).has("demo"),
  theme: THEMES[hash] ? hash : store.get("hq-theme", "night"),
  view: hash === "list" ? "list" : store.get(isPhone ? "hq-view-phone" : "hq-view", isPhone ? "list" : "3d"),
  filter: "all",
  lastOk: 0,
  failed: false,
  selected: null,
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
sun.shadow.mapSize.set(2048, 2048);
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
};
const M = {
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
  rack: new THREE.MeshStandardMaterial({ color: 0x0d1420, roughness: 0.5 }),
  meeting: new THREE.MeshStandardMaterial({ color: 0x2563eb, roughness: 0.6 }),
  book: ["#ef4444", "#3b82f6", "#eab308", "#22c55e", "#a855f7"].map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.7 })),
  led: ["#22d3ee", "#22c55e", "#60a5fa"].map((c) => new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 2 })),
  floor: new THREE.MeshStandardMaterial({ color: 0x0a1428, roughness: 0.9 }),
  wall: new THREE.MeshStandardMaterial({ color: 0x0b1832, roughness: 0.8 }),
  neon: new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 3.2 }),
  grid: new THREE.LineBasicMaterial({ color: 0x183056, transparent: true, opacity: 0.7 }),
};
const PACKET_GEO = new THREE.SphereGeometry(0.075, 12, 8);
const SHARED_GEO = new Set([...Object.values(G), PACKET_GEO]);
const SHARED_MAT = new Set(Object.values(M).flat());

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
let hallZ = 0;
let sign = null;
let layoutKey = "";
let firstPlacement = true;

const WW = 9; // west wing width (break room, studio)
const DW = 10; // department room width
const EW = 10; // east wing width (server, meeting, kitchen, restrooms)
const SD = 7; // south strip depth (owner's office, reception)

function zone(parent, x, z, w, d, color, name, small = false, floor = null) {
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
  const chair = new THREE.MeshStandardMaterial({ color: chairColor, roughness: 0.7 });
  block(parent, chair, x - 0.28, z + 0.38, 0.56, 0.52, 0.4, 0.08);
  block(parent, chair, x - 0.28, z + 0.86, 0.56, 0.08, 0.48, 0.55);
  block(parent, M.dark, x - 0.04, z + 0.6, 0.08, 0.08, 0, 0.4);
  return { screenMat, seat: new THREE.Vector3(x, 0.46, z + 0.64), face: 0 }; // robot sits facing the monitor
}

function couch(parent, x, z) {
  parent.add(mesh(G.couchBase, M.couch, x, 0.2, z));
  parent.add(mesh(G.couchBack, M.couch, x, 0.68, z - 0.42));
  for (const sx of [-1, 1]) parent.add(mesh(G.couchArm, M.couch, x + sx * 1.62, 0.5, z - 0.02));
  for (const dx of [-1.02, 0, 1.02]) parent.add(mesh(G.cushion, M.cushion, x + dx, 0.43, z + 0.04));
  return [-1.02, 0, 1.02].map((dx) => ({ pos: new THREE.Vector3(x + dx, 0.5, z + 0.05), face: Math.PI })); // facing the viewer
}

function buildBreakRoom(parent, d) {
  zone(parent, 0, 0, WW, d, "#f472b6", "Break Room", false, "#1b2656");
  // TV on the back wall
  block(parent, M.dark, 3.2, 0.2, 2.6, 0.08, 1.05, 0.85);
  const tv = new THREE.MeshStandardMaterial({ color: 0x0b1a3a, emissive: 0x1e40af, emissiveIntensity: 0.35 });
  block(parent, tv, 3.3, 0.29, 2.4, 0.02, 1.12, 0.71, false);
  // couches in rows, facing the viewer
  const rows = Math.max(1, Math.floor((d - 3) / 2.6));
  for (let r = 0; r < rows; r++) {
    for (const cx of [2.4, 6.6]) breakSeats.push(...couch(parent, cx, 2.6 + r * 2.6));
  }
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
}

function buildOwnerOffice(parent, x, z, d) {
  zone(parent, x, z, 9, d, "#eab308", "Owner's Office");
  block(parent, M.desk, x + 2.5, z + 1.8, 3.6, 1.4, 0, 0.8);
  block(parent, M.dark, x + 3.9, z + 3.6, 0.8, 0.8, 0, 1.2);
  for (let i = 0; i < 14; i++) block(parent, M.book[i % M.book.length], x + 6.7 + (i % 7) * 0.28, z + 0.3 + Math.floor(i / 7) * 0.0, 0.22, 0.5, 0.05 + Math.floor(i / 7) * 0.75, 0.62);
  block(parent, M.desk, x + 6.6, z + 0.2, 2.1, 0.7, 0, 0.04);
  block(parent, M.desk, x + 6.6, z + 0.2, 2.1, 0.7, 0.72, 0.04);
  plant(parent, x + 0.8, z + d - 0.8);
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
  const racks = 5;
  for (let i = 0; i < racks; i++) {
    const rx = x + 1 + i * 1.7;
    block(parent, M.rack, rx, z + 0.6, 1.1, 1.0, 0, 2.0);
    for (let k = 0; k < 9; k++) {
      const led = M.led[(i + k) % M.led.length];
      block(parent, led, rx + 0.15 + (k % 3) * 0.3, z + 1.61, 0.12, 0.02, 0.4 + Math.floor(k / 3) * 0.5 + (k % 2) * 0.12, 0.06, false);
    }
  }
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
}

function buildKitchen(parent, x, z, w, d) {
  zone(parent, x, z, w, d, "#a5b4fc", "Kitchen", true);
  block(parent, M.white, x + 0.4, z + 0.4, w - 0.8, 0.7, 0, 0.95);
  block(parent, M.white, x + 0.4, z + 0.4, 0.8, 1.0, 0, 1.9); // fridge
  parent.add(mesh(G.cyl, M.white, x + w / 2, 0.75, z + d - 1.8, 1.5, 0.06, 1.5));
  for (const [dx, dz] of [[-1.1, 0], [1.1, 0], [0, -1.1], [0, 1.1]]) block(parent, M.dark, x + w / 2 + dx - 0.2, z + d - 1.8 + dz - 0.2, 0.4, 0.4, 0, 0.45);
}

function buildRestrooms(parent, x, z, w, d) {
  zone(parent, x, z, w, d, "#94a3b8", "Restrooms", true);
  for (let i = 0; i < 3; i++) block(parent, M.white, x + 0.4 + i * 1.3, z + 0.3, 0.06, 1.6, 0, 1.4);
  block(parent, M.white, x + 0.4, z + 0.3, 3.9, 0.06, 0, 1.4);
  block(parent, M.white, x + 0.5, z + d - 1.0, w - 1.0, 0.5, 0, 0.85); // sinks
}

function buildDepartment(parent, x, z, d, name, color, members) {
  zone(parent, x, z, DW, d, color, name);
  const back = new THREE.MeshStandardMaterial({ color: 0x0b1424, roughness: 0.8 });
  block(parent, back, x + 0.1, z + 0.08, DW - 0.2, 0.12, 0, 1.0); // glass partition at the back
  const seats = [];
  members.forEach((agent, i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    const dx = x + 1.8 + col * 3.2;
    const dz = z + 1.6 + row * 2.7;
    seats.push({ agent, ...desk(parent, dx, dz, color) });
  });
  plant(parent, x + DW - 0.6, z + 0.6, 0.8);
  return seats;
}

// an empty department slot: room to grow
function buildOpenDesks(parent, x, z, d) {
  zone(parent, x, z, DW, d, "#64748b", "Open desks", true);
  for (let i = 0; i < 3; i++) desk(parent, x + 1.8 + i * 3.2, z + 1.6, "#475569");
  plant(parent, x + DW - 0.7, z + d - 0.8, 0.9);
}

function buildShell(parent, W, D) {
  block(parent, M.floor, -0.3, -0.3, W + 0.6, D + 0.6, -0.25, 0.25, false);
  // floor grid
  const pts = [];
  for (let x = 0; x <= W; x += 1.5) pts.push(x, 0.005, 0, x, 0.005, D);
  for (let z = 0; z <= D; z += 1.5) pts.push(0, 0.005, z, W, 0.005, z);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  parent.add(new THREE.LineSegments(geo, M.grid));
  // walls: back, left, right full height; front is a low curb so you can see in
  block(parent, M.wall, -0.3, -0.3, W + 0.6, 0.3, 0, 1.9);
  block(parent, M.wall, -0.3, -0.3, 0.3, D + 0.6, 0, 1.9);
  block(parent, M.wall, W, -0.3, 0.3, D + 0.6, 0, 1.9);
  block(parent, M.wall, -0.3, D, W + 0.6, 0.3, 0, 0.35);
  // neon strips along the top of the walls and the floor line
  block(parent, M.neon, 0, 0, W, 0.06, 1.75, 0.07, false);
  block(parent, M.neon, 0, 0, W, 0.06, 0.25, 0.05, false);
  block(parent, M.neon, 0, 0, 0.06, D, 1.75, 0.07, false);
  block(parent, M.neon, W - 0.06, 0, 0.06, D, 1.75, 0.07, false);
  for (const px of [0, W - 0.08]) block(parent, M.neon, px, D - 0.08, 0.08, 0.08, 0, 1.9, false);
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
  sign = null;

  const groups = groupsOf(app.agents.filter((a) => !isSub(a)));
  const cols = Math.max(2, Math.min(3, groups.length)); // at least two department slots wide
  const rows = Math.max(1, Math.ceil(groups.length / cols));
  const roomDepth = (n) => Math.max(7, Math.ceil(n / 3) * 2.7 + 1.6);
  const rowDepths = Array.from({ length: rows }, (_, r) =>
    Math.max(7, ...groups.slice(r * cols, r * cols + cols).map(([, m]) => roomDepth(m.length))));
  const deptDepth = rowDepths.reduce((s, v) => s + v, 0);
  const D = Math.max(deptDepth + SD, 22);
  const W = WW + cols * DW + EW;
  hallZ = deptDepth + 0.9;

  buildShell(office, W, D);

  const breakD = Math.round(D * 0.62);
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
        seats.push(...buildDepartment(office, WW + c * DW, z, rowDepths[r], entry[0], color, entry[1]));
      } else {
        buildOpenDesks(office, WW + c * DW, z, rowDepths[r]);
      }
    }
    z += rowDepths[r];
  }

  // south strip
  buildOwnerOffice(office, WW, deptDepth, D - deptDepth);
  buildReception(office, WW + 9, deptDepth, cols * DW - 9, D - deptDepth);

  // east wing
  const ex = WW + cols * DW;
  const sD = Math.round(D * 0.28);
  const mD = Math.round(D * 0.34);
  buildServerRoom(office, ex, 0, sD);
  buildMeetingRoom(office, ex, sD, mD);
  buildKitchen(office, ex, sD + mD, EW / 2, D - sD - mD);
  buildRestrooms(office, ex + EW / 2, sD + mD, EW / 2, D - sD - mD);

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

// ======================================================================
// Robots
// ======================================================================

function makeBot(agent, seat, scale = BOT_SCALE) {
  const g = new THREE.Group();
  const accent = new THREE.MeshStandardMaterial({ color: systemColor(agent.system), roughness: 0.5, emissive: systemColor(agent.system), emissiveIntensity: 0.15 });
  const eyeMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 1 });
  const lampMat = new THREE.MeshStandardMaterial({ color: 0x777777, emissive: 0x000000 });
  g.add(mesh(G.torso, M.robot, 0, 0.25, 0));
  g.add(mesh(G.head, M.robot, 0, 0.7, 0));
  const face = mesh(G.face, M.face, 0, 0.7, -0.192, 1, 1, 1, false);
  face.rotation.y = Math.PI; // the robot's front is -z
  g.add(face);
  for (const ex of [-0.08, 0.08]) g.add(mesh(G.eye, eyeMat, ex, 0.71, -0.2, 1, 1, 1, false));
  const emblem = mesh(G.emblem, accent, 0, 0.3, -0.172, 1, 1, 1, false);
  emblem.rotation.x = Math.PI / 2;
  g.add(emblem);
  const arms = [-1, 1].map((sx) => {
    const a = mesh(G.arm, accent, sx * 0.29, 0.24, 0);
    a.rotation.z = sx * 0.18;
    g.add(a);
    return a;
  });
  const legs = [-1, 1].map((sx) => {
    const l = mesh(G.leg, accent, sx * 0.11, -0.16, 0);
    g.add(l);
    return l;
  });
  g.add(mesh(G.cyl, M.dark, 0, 0.94, 0, 0.025, 0.2, 0.025, false));
  g.add(mesh(G.lamp, lampMat, 0, 1.06, 0, 1, 1, 1, false));

  const name = h("span", { class: "name" }, nameOf(agent));
  const msg = h("span", { class: "msg" });
  const dot = h("span", { class: "dot" });
  const el = h("div", { class: isSub(agent) ? "bot-tag sub" : "bot-tag" }, dot, name, badge(agent.system), msg);
  const tag = tagObject(el, 0, TAG_Y, 0, 0.5, 1);
  g.add(tag);

  g.scale.setScalar(scale);
  g.traverse((o) => { o.userData.agentId = agent.id; });
  office.add(g);
  return {
    g, eyeMat, lampMat, arms, legs, el, tag, name, msg, dot, desk: seat, state: null,
    path: [], target: null, sitting: true, phase: Math.random() * 6,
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

function seatFor(bot, st, restIndex) {
  if (RESTING.has(st)) {
    const s = breakSeats[restIndex];
    if (s) return { pos: s.pos, face: s.face, sit: true };
    // more resting robots than seats: stand in rows near the TV
    const i = restIndex - breakSeats.length;
    return { pos: new THREE.Vector3(1.2 + (i % 6) * 1.2, STAND_Y, 1.2 + Math.floor(i / 6) * 1.1), face: Math.PI, sit: false };
  }
  return { pos: bot.desk.seat, face: bot.desk.face, sit: true };
}

function placeBots() {
  let rest = 0;
  for (const a of app.agents) {
    if (isSub(a)) continue;
    const bot = bots.get(a.id);
    if (!bot) continue;
    const st = stateOf(a);
    const spot = seatFor(bot, st, RESTING.has(st) ? rest++ : 0);
    const same = bot.target && bot.target.pos.equals(spot.pos);
    if (!same) {
      bot.target = spot;
      if (firstPlacement || reduceMotion) {
        bot.g.position.copy(spot.pos);
        bot.g.rotation.y = spot.face;
        bot.path = [];
        setPose(bot, spot.sit);
      } else {
        // stand up, walk out to the hallway, along it, then in to the new spot
        const p = bot.g.position;
        setPose(bot, false);
        p.y = bot.standY;
        bot.path = [new THREE.Vector3(p.x, 0, hallZ), new THREE.Vector3(spot.pos.x, 0, hallZ), spot.pos.clone()];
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
  if (bot.state === st) return;
  bot.state = st;
  const color = new THREE.Color(STATES[st].hex);
  const resting = RESTING.has(st);
  bot.lampMat.color.copy(color);
  bot.lampMat.emissive.copy(st === "no_update" ? new THREE.Color(0) : color);
  bot.eyeMat.color.copy(resting ? new THREE.Color(0xdbeafe) : color);
  bot.eyeMat.emissive.copy(resting ? new THREE.Color(0x9fd8ff) : color);
  bot.desk.screenMat?.emissive.copy(resting ? new THREE.Color(0x0b1b33) : color);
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
let homeShown = false;
function updateHomeButton() {
  const away = !!home && (camera.position.distanceTo(home.p) > 1.5 || controls.target.distanceTo(home.t) > 1);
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
let downAt = null;
labels.domElement.addEventListener("pointerdown", (e) => { downAt = [e.clientX, e.clientY]; });
labels.domElement.addEventListener("pointerup", (e) => {
  if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 5) return; // a drag, not a click
  const id = pick(e);
  if (id) select(id, true, true);
  else if (app.selected) select(null);
});
labels.domElement.addEventListener("pointermove", (e) => { labels.domElement.style.cursor = pick(e) ? "pointer" : "grab"; });

new ResizeObserver(() => fitCamera(false)).observe(wrap);

const clockT = new THREE.Clock();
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
      }
    } else if (!reduceMotion) {
      const typing = bot.state === "working" && bot.sitting;
      bot.g.position.y = bot.target.pos.y + (typing ? Math.max(0, Math.sin(t * 4 + bot.phase)) * 0.02 : 0);
      bot.arms.forEach((a, i) => { a.rotation.x = typing ? -0.9 + Math.sin(t * 14 + i * 2 + bot.phase) * 0.12 : 0; });
    }
    if (bot.grow < 1) {
      bot.grow = Math.min(1, bot.grow + dt / 0.45);
      bot.g.scale.setScalar(bot.scale * (1 - (1 - bot.grow) ** 3));
    }
    const l = level(bot.state, t, bot.phase);
    bot.lampMat.emissiveIntensity = l * 2.2;
    bot.eyeMat.emissiveIntensity = RESTING.has(bot.state) ? 0.5 : 0.8 + l * 0.9;
    if (bot.desk.screenMat) bot.desk.screenMat.emissiveIntensity = RESTING.has(bot.state) ? 0.5 : 0.5 + l * 0.6;
    if (bot.beam) updateBeam(bot, t);
  }
  if (!reduceMotion) {
    M.led.forEach((m, i) => { m.emissiveIntensity = 1.2 + Math.max(0, Math.sin(t * (2.3 + i * 1.7) + i)) * 2.2; });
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
  controls.update();
  updateHomeButton();
  composer.render();
  labels.render(scene, camera);
  spreadTags();
});

// Robots resting side by side have tags in the same spot on screen. Each frame, a resting robot's tag
// that would cover a tag nearer the bottom of the screen, or a room sign, moves up until it's clear, at
// any zoom. A room sign that still covers a name tag (a robot at its desk can't move) fades behind it.
const overlaps = (a, b, gap = 2) => a.left < b.right + gap && a.right > b.left - gap && a.top < b.bottom + gap && a.bottom > b.top - gap;
function spreadTags() {
  const rooms = [];
  for (const el of roomTags) {
    if (el.style.display === "none") continue;
    const r = el.getBoundingClientRect();
    if (r.width) rooms.push({ el, left: r.left, right: r.right, top: r.top, bottom: r.bottom });
  }
  const tags = [];
  for (const b of bots.values()) {
    if (b.el.style.display === "none") continue;
    const r = b.el.getBoundingClientRect();
    if (!r.width) continue;
    const shift = b.shift || 0;
    tags.push({ b, movable: b.el.classList.contains("rest"), left: r.left, right: r.right, bottom: r.bottom + shift, h: r.height, shift });
  }
  tags.sort((p, q) => (p.movable - q.movable) || (q.bottom - p.bottom)); // fixed tags first, then from the bottom up
  const placed = [];
  const blockers = (t) => (t.movable ? [...rooms, ...placed] : placed);
  for (const t of tags) {
    let bottom = t.bottom;
    if (t.movable) {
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
    placed.push({ left: t.left, right: t.right, top: bottom - t.h, bottom });
    const shift = Math.round(t.bottom - bottom);
    if (shift !== t.shift) {
      t.b.shift = shift;
      t.b.el.style.marginTop = shift ? `${-shift}px` : "";
    }
  }
  for (const rm of rooms) {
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
  if (isPhone && app.selected && app.view === "list") $("card").scrollIntoView({ block: "start", behavior: reduceMotion ? "auto" : "smooth" });
}

// the card at the top of the side panel for the selected robot
let removeArmed = null;
function renderCard() {
  const card = $("card");
  const a = app.agents.find((x) => x.id === app.selected);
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
    ["App", d.app],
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
  card.replaceChildren(...[
    h("header", {},
      h("h2", {}, h("span", { class: "dot", color: st.hex }), a.name),
      h("button", { type: "button", class: "x", "aria-label": "Close", onclick: () => select(null) }, "\u00d7")
    ),
    h("p", { class: "meta" },
      badge(a.system),
      h("span", {}, a.group),
      h("b", { color: st.hex }, st.label),
      live(a.updatedAt, { before: "last report ", after: " ago" }),
      live(since, { fmt: "span", before: "in this state " })
    ),
    h("p", { class: "doing" }, a.message || "No message yet."),
    facts.length ? h("dl", {}, facts.map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])) : null,
    steps.length > 1 ? h("details", {},
      h("summary", {}, `Recent steps (${steps.length})`),
      h("ol", { class: "steps" }, steps.map((x) => h("li", {},
        h("span", { class: "dot", color: (STATES[x.s] ?? STATES.idle).hex }),
        h("span", {}, x.m || STATES[x.s]?.label || ""),
        h("time", {}, time(x.t)))))
    ) : null,
    askRc ? h("p", { class: "hint" }, "To type to this session from here, run /rc in it (or turn on Remote Control for all sessions).") : null,
    h("div", { class: "actions" },
      live_ ? h("a", { class: "btn btn-solid", href: live_, target: "_blank", rel: "noopener noreferrer", title: "Type to it, approve and stop it on claude.ai/code" }, "Open live session \u2197") : null,
      h("button", { type: "button", class: live_ ? "btn" : "btn btn-solid", onclick: () => openTerminal(a.id) }, term.id === a.id ? "Terminal is open" : "Open terminal"),
      d.lastReport?.id ? h("button", { type: "button", class: "btn", title: d.lastReport.title, onclick: () => openReport(a.id, d.lastReport.id) }, "Read report") : null,
      ...taskButtons(a),
      app.view === "3d" ? h("button", { type: "button", class: "btn", onclick: () => focusOn(a.id) }, "Find in office") : null,
      app.view === "list" ? h("button", { type: "button", class: "btn", onclick: () => seeInOffice(a.id) }, "See in office") : null,
      h("button", {
        type: "button",
        class: armed ? "btn danger" : "btn",
        onclick: () => (armed ? removeAgent(a) : ((removeArmed = a.id), renderCard())),
      }, armed ? "Click again to remove" : "Remove from office")
    ),
  ].filter(Boolean));
}

// ======================================================================
// Run now / Stop: the bot's "AgentHQ - <name>" scheduled task on your PC, through the same login
// and relay as the PowerShell panel. The PC helper (scripts/hq_shell.py) only touches those tasks.

const pcTasks = { list: [], at: 0, loading: false, busy: "", armed: "", note: "", noteFor: "", off: false };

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

const taskFor = (a) => (app.demo ? demoTask(a) : pcTasks.list.find((t) => t.bot === a.name)) || null;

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
  const short = t.bot;
  const out = [];
  if (t.state === "Running") {
    const armed = pcTasks.armed === t.name;
    out.push(h("button", {
      type: "button", class: armed ? "btn danger" : "btn", "aria-busy": pcTasks.busy === t.name ? "true" : null,
      onclick: () => (armed ? taskAction("stop", t) : armTaskStop(t)),
    }, armed ? `Click again to stop ${short}` : "Stop"));
  } else if (t.state !== "Disabled") {
    out.push(h("button", {
      type: "button", class: "btn", "aria-busy": pcTasks.busy === t.name ? "true" : null,
      onclick: () => taskAction("run", t),
    }, pcTasks.busy === t.name ? "Starting\u2026" : "Run now"));
  }
  if (pcTasks.note && pcTasks.noteFor === t.name) out.push(h("span", { class: "task-note", role: "status" }, pcTasks.note));
  return out;
}

function armTaskStop(t) {
  pcTasks.armed = t.name;
  renderCard();
  setTimeout(() => { if (pcTasks.armed === t.name) { pcTasks.armed = ""; renderCard(); } }, 5000);
}

async function taskAction(action, t) {
  if (pcTasks.busy) return;
  pcTasks.busy = t.name;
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
    pcTasks.at = Date.now();
    renderCard();
    setTimeout(() => loadPcTasks(true), 4000); // the bot's own check-in follows; refresh the task state too
  }
}

// the simulation's pretend tasks
const demoTasks = new Map();
function demoTask(a) {
  if (isSub(a) || a.system === "Claude Code" && a.name !== "Job Hunter") return null;
  if (!demoTasks.has(a.name)) {
    demoTasks.set(a.name, { name: `AgentHQ - ${a.name}`, bot: a.name, state: a.status === "working" ? "Running" : "Ready",
      last: new Date(Date.now() - 3600_000 * 5).toISOString(), result: 0,
      next: a.name === "Job Hunter" ? new Date(Date.now() + 20 * 3600_000).toISOString() : "", control: true });
  }
  return demoTasks.get(a.name);
}
function demoTaskAction(action, t) {
  t.state = action === "run" ? "Running" : "Ready";
  if (action === "run") t.last = new Date().toISOString();
  pcTasks.note = action === "run" ? "Started (simulated)." : "Stopped (simulated).";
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
| 1 | High | Security Engineering Intern | Example Corp | Louisville, KY | [Link](https://example.com/jobs/1) |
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
  off: "Get a notification when a bot needs your approval or hits an error.",
  on: "This device gets a notification when a bot needs your approval or hits an error.",
};

// rebuilt only when something in it changes, so a refresh never steals focus from its buttons
let pushDrawn = "";
function renderPushBox() {
  const key = JSON.stringify([push.state, push.note, push.busy, app.demo]);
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
    push.note ? h("p", { class: "push-note", role: "status" }, push.note) : null);
}

checkPush().then(() => renderCheckup());

// ======================================================================
// Morning summary (GET /api/summary): what needs you, missed runs, what ran, new reports.
// Opens from the Check-up tab and from the 8:30 AM phone alert (?summary=1).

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
      note.textContent = data.ok ? (data.sent ? "Sent to your phone." : "No phone has alerts turned on. Turn them on in Check-up.") : data.error || "That didn't work.";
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
    .map((a) => line(a, stateOf(a) === "error" ? "hit an error" : "is waiting for your approval"));
  const missed = bots.filter((a) => missedRun(a, now)).map((a) => `- **${a.name}** missed its ${runTime(missedRun(a, now))} run. It catches up the next time you log on.`);
  const ran = bots.filter((a) => app.events.some((e) => e.agentId === a.id && e.status === "answered"))
    .map((a) => `- **${a.name}**: finished ${app.events.filter((e) => e.agentId === a.id && e.status === "answered").length === 1 ? "once" : `${app.events.filter((e) => e.agentId === a.id && e.status === "answered").length} times`}. Latest: ${a.message || "no message"}`);
  const sections = [];
  if (needs.length) sections.push({ heading: "Needs you", lines: needs });
  if (missed.length) sections.push({ heading: "Missed runs", lines: missed });
  sections.push({ heading: "Since yesterday evening", lines: ran.length ? ran : ["- No bot finished a run."] });
  const reports = bots.filter((a) => a.detail?.lastReport?.id).map((a) => ({ id: a.detail.lastReport.id, agentId: a.id, name: a.name, title: a.detail.lastReport.title, ts: a.updatedAt }));
  if (reports.length) sections.push({ heading: "New reports", lines: [] });
  const headline = needs.length || missed.length
    ? [needs.length ? `${needs.length} need${needs.length === 1 ? "s" : ""} you` : "", missed.length ? `${missed.length} missed run${missed.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ")
    : `All quiet: ${bots.length} bot${bots.length === 1 ? "" : "s"} healthy`;
  return { day: new Date(now).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }) + " (simulated)", headline, sections, reports };
}

// Opening the HQ from an alert (?agent=<id>) flies to that bot; ?summary=1 opens the morning summary.
let pendingAgent = new URLSearchParams(location.search).get("agent");
let pendingSummary = new URLSearchParams(location.search).has("summary");
function openPendingAgent() {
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
  const params = new URL(e.data.url, location.origin).searchParams;
  pendingAgent = params.get("agent");
  pendingSummary = params.has("summary");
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
    const text = kind === "ask" && !/^(needs|wants)\b/i.test(l.t) ? `Needs approval: ${l.t}` : l.t || TERM_TEXT[kind] || "";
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

const XTERM = "https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0";
const XTERM_FIT = "https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.11.0/lib/addon-fit.mjs";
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
  $("shell-foot").textContent = text;
  $("shell-foot").hidden = !text;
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
  let lib;
  try {
    lib = await loadXterm();
  } catch {
    shellState("Couldn't load", "error");
    shellNote("Couldn't load the terminal (xterm.js from cdn.jsdelivr.net). Reload the page and try again.");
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

function renderChips() {
  const c = counts();
  $("chips").replaceChildren(...ORDER.map((s) => h("li", {}, h("span", { class: "dot", color: STATES[s].hex }), STATES[s].label, h("b", {}, String(c[s])))));
  $("legend").replaceChildren(
    ...ORDER.map((s) => h("li", {}, h("span", { class: "dot", color: STATES[s].hex }), STATES[s].label)),
    h("li", {}, h("span", { class: "line", color: HANDOFF_HEX }), "Handoff")
  );
}

function visibleAgents() {
  return app.filter === "all" ? app.agents : app.agents.filter((a) => a.system === app.filter);
}

function renderFilters() {
  const systems = [...new Set(app.agents.map((a) => a.system))].sort();
  if (app.filter !== "all" && !systems.includes(app.filter)) app.filter = "all";
  const chip = (value, text) => h("button", {
    type: "button",
    "aria-pressed": String(app.filter === value),
    onclick: () => { app.filter = value; renderFilters(); renderTeam(); renderList(); },
  }, text);
  $("filters").replaceChildren(chip("all", "All systems"), ...systems.map((s) => chip(s, s)));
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

function renderTeam() {
  const panel = $("team");
  const list = visibleAgents();
  if (!list.length) {
    panel.replaceChildren(h("p", { class: "none" }, app.agents.length ? "No agents use this system." : "No agents have checked in yet."));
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
              h("span", { class: "top" }, h("span", { class: "name" }, nameOf(a)), badge(a.system), a.detail?.app ? h("span", { class: "badge app-badge" }, a.detail.app) : null),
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
  view.at = Date.now();
  view.loading = false;
  then();
}
const loadUsage = () => loadPanel(usageView, () => `/api/usage?days=${usageView.days}`, () => demoUsage(usageView.days), 60_000, renderUsage);
const loadReview = () => loadPanel(reviewView, () => "/api/review", demoReview, 300_000, renderReview);

function demoUsage(days) {
  const rows = app.agents.filter((a) => !isSub(a)).slice(0, 9).map((a, i) => {
    const cc = /claude|codex|gemini/i.test(a.system);
    const total = cc ? Math.round((900_000 / (i + 1)) * days) : 0;
    const tokens = cc ? { input: Math.round(total * 0.04), output: Math.round(total * 0.03), cacheRead: Math.round(total * 0.85), cacheCreation: Math.round(total * 0.08) } : {};
    return { id: a.id, name: a.name, system: a.system, group: a.group, runs: Math.max(1, (9 - i) * days), tokens, total, cost: cc ? Math.round(total * 0.0000024 * 100) / 100 : 0 };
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
    ? "Tokens come from Claude Code, matched to each desk. Cost is what those tokens would cost at API prices; a Claude plan charges its plan price instead."
    : "Runs are counted already. For tokens, run  python scripts\\enable_usage.py  once on the PC and restart Claude Code.";
  if (!d.rows.length) return [head, h("p", {}, d.days === 1 ? "No runs yet today." : "No runs in the last 7 days."), h("p", {}, note)];
  const known = new Set(app.agents.map((a) => a.id));
  const cell = (r) => {
    const parts = (d.kinds || Object.keys(KIND_NAMES)).filter((k) => r.tokens[k]).map((k) => `${KIND_NAMES[k] || k}: ${r.tokens[k].toLocaleString()}`);
    return h("td", { class: "num", title: parts.join("\n") || null }, r.total ? fmtTokens(r.total) : "");
  };
  return [head,
    h("table", { class: "usage-table" },
      h("thead", {}, h("tr", {}, h("th", {}, "Bot"), h("th", { class: "num" }, "Runs"), h("th", { class: "num" }, "Tokens"), h("th", { class: "num", title: "At API prices" }, "API cost"))),
      h("tbody", {}, d.rows.map((r) => h("tr", known.has(r.id) ? { class: "pick", tabindex: "0", onclick: () => select(r.id, true, true), onkeydown: (e) => { if (e.key === "Enter") select(r.id, true, true); } } : {},
        h("td", {}, h("span", { class: "dot", color: systemColor(r.system) }), r.name),
        h("td", { class: "num" }, r.runs ? String(r.runs) : ""),
        cell(r),
        h("td", { class: "num" }, fmtCost(r.cost))))),
      h("tfoot", {}, h("tr", {}, h("td", {}, "All bots"), h("td", { class: "num" }, String(d.total.runs)), h("td", { class: "num" }, d.total.total ? fmtTokens(d.total.total) : ""), h("td", { class: "num" }, fmtCost(d.total.cost))))),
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
// a scheduled bot whose next run came and went with no check-in (PC off or asleep)
const missedRun = (a, now = Date.now()) => {
  const next = Number(a.detail?.nextRun);
  return next > 0 && now > next + 30 * 60_000 && a.updatedAt < next && stateOf(a) !== "working" ? next : 0;
};
function scheduleText(a, d) {
  const missed = missedRun(a);
  if (missed) return h("span", {}, `${d.schedule}. `, h("b", { class: "warn" }, `Missed ${runTime(missed)}`), ", it runs when you next log on.");
  return d.nextRun ? `${d.schedule}. Next: ${runTime(d.nextRun)}` : d.schedule;
}

function renderCheckup() {
  const panel = $("checkup-list");
  renderPushBox();
  renderReview();
  const now = Date.now();
  const items = [];
  for (const a of app.agents) {
    const st = stateOf(a);
    const age = now - a.updatedAt;
    const missed = missedRun(a, now);
    if (missed) items.push([a, "needs_approval", `${a.name} missed its ${runTime(missed)} run`, "The PC was probably off or asleep. It catches up the next time you log on."]);
    if (st === "error") items.push([a, st, `${a.name} hit an error`, a.message || "Check its logs, then run it again."]);
    else if (st === "needs_approval") items.push([a, st, `${a.name} is waiting for your approval`, a.message || "Open its session to approve or deny."]);
    else if (st === "no_update") items.push([a, st, `${a.name} went quiet ${ago(a.updatedAt, now)} ago while working`, "It may have crashed or lost its connection."]);
    else if (age > 3 * 24 * 3600 * 1000) items.push([a, "idle", `${a.name} hasn't checked in for ${ago(a.updatedAt, now)}`, "Retired? Click it, then use Remove from office on its card."]);
  }
  if (!items.length) {
    panel.replaceChildren(h("p", { class: "ok" }, h("span", { class: "dot", color: STATES.working.hex }), app.agents.length ? "All agents look healthy." : "No agents to check yet."));
    return;
  }
  panel.replaceChildren(h("ul", { class: "checks" }, items.map(([a, st, title, sub]) =>
    h("li", {}, h("span", { class: "dot", color: STATES[st].hex }), h("span", {}, h("b", {}, title), h("span", { class: "sub" }, sub)), h("span", {}))
  )));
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
  $("listview").replaceChildren(rows.length
    ? h("table", {}, h("thead", {}, h("tr", {}, ["Agent", "System", "Status", "Message", "Updated"].map((c) => h("th", {}, c)))), h("tbody", {}, rows))
    : h("p", { class: "none" }, "No agents have checked in yet."));
}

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
  // on phones the button names where it takes you; on wider screens it's a List view toggle
  $("list-btn").textContent = isPhone && view === "list" ? "Office view" : "List view";
  $("list-btn").setAttribute("aria-pressed", String(!isPhone && view === "list"));
  $("scene").hidden = view !== "3d";
  $("listview").hidden = view !== "list";
  if (view === "3d") { fitCamera(true); clockT.getDelta(); }
  renderList();
  renderCard(); // its buttons depend on the view
}

function render() {
  document.title = app.title;
  $("title").textContent = app.title;
  $("login-title").textContent = app.title;
  $("demo-btn").setAttribute("aria-pressed", String(app.demo));
  $("demo-btn").hidden = PREVIEW;
  $("logout-btn").hidden = app.demo;

  const key = groupsOf(app.agents.filter((a) => !isSub(a))).map(([g, m]) => g + ":" + m.map((a) => a.id + "/" + a.system).join(",")).join("|");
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
    Object.assign(app, { title: data.title, agents: data.agents, events: data.events, lastOk: Date.now(), failed: false });
    render();
    openPendingAgent();
    if (push.state === "checking") checkPush().then(renderCheckup);
  } catch {
    app.failed = true;
    renderConn();
  } finally {
    fetching = false;
  }
}

function showLogin() { $("login").hidden = false; $("password").focus(); }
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
  await fetch("/api/logout", { method: "POST" }).catch(() => null);
  closeTerminal();
  Object.assign(app, { agents: [], events: [], lastOk: 0 });
  render();
  showLogin();
});

// ---------- simulated work (runs only in your browser; nothing is sent) ----------

const DEMO = [
  ["Claude Code: agent-hq", "Dev sessions", "Claude Code"],
  ["Claude Code: pick-engine", "Dev sessions", "Claude Code"],
  ["Codex: edgelab", "Dev sessions", "Codex"],
  ["CSE 546 helper", "School", "Claude"],
  ["CIS 481 notes", "School", "Claude"],
  ["Study audio", "School", "ElevenLabs"],
  ["GooseSlots editor", "FoxLine Media", "Claude Code"],
  ["History writer", "FoxLine Media", "Grok"],
  ["History cover", "FoxLine Media", "Grok"],
  ["Thumbnail bot", "FoxLine Media", "Python"],
  ["Kalshi scanner", "Trading", "Python"],
  ["Odds engine", "Trading", "Python"],
  ["Inbox sorter", "Ops", "Grok"],
  ["Morning brief", "Ops", "Claude"],
  ["Ledger", "Ops", "Grok"],
  ["Job Hunter", "Ops", "Claude Code"],
];
const DEMO_MSG = {
  working: ["Using Edit: src/index.js", "Using Bash: npm test", "Using Read: README.md", "Drafting chapter 3", "Pulling today's forecasts", "Rendering clip 4 of 9"],
  needs_approval: ["Wants to use Bash: git push origin main", "Wants to use Write: public/app.js", "Wants to send 3 emails"],
  answered: ["Done, waiting for you", "Posted the daily pick", "Summary ready"],
  error: ["Turn stopped by an API error", "Rate limited by the API"],
  idle: ["Office check-in", "Session ended"],
};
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
  const hunter = app.agents.find((a) => a.name === "Job Hunter");
  if (hunter) {
    hunter.detail.lastReport = { id: DEMO_REPORT.id, t: DEMO_REPORT.ts, title: DEMO_REPORT.title };
    hunter.detail.schedule = "Weekdays at 8:12 AM";
    hunter.detail.nextRun = Date.now() + 20 * 3600_000;
  }
  app.events = [];
  // the first session is busy and has handed work to two subagents
  Object.assign(app.agents[0], { status: "working", state: "working", message: "Using Agent: Map how hooks are parsed" });
  demoSubs = 0;
  addDemoSub(app.agents[0], "Explore", "Find where hooks are parsed");
  addDemoSub(app.agents[0], "Plan", "Plan the subagent robots");
  render();
  if (PREVIEW) {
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
  app.demo = false;
  closeTerminal();
  clearInterval(demoTimer);
  clearInterval(subTimer);
  Object.assign(app, { agents: [], events: [], lastOk: 0, failed: false });
  render();
  refresh();
}

$("demo-btn").addEventListener("click", () => (app.demo ? stopDemo() : startDemo()));
document.querySelectorAll("[data-demo-on]").forEach((b) => b.addEventListener("click", startDemo));

// ---------- tabs, theme, view, keys ----------

document.querySelectorAll('[role="tab"]').forEach((tab) =>
  tab.addEventListener("click", () => {
    document.querySelectorAll('[role="tab"]').forEach((t) => {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      $(t.getAttribute("aria-controls")).hidden = !on;
    });
    $("filters").hidden = tab.id !== "tab-team";
    if (tab.id === "tab-usage") renderUsage();
    if (tab.id === "tab-checkup") renderReview();
  })
);

document.querySelectorAll("[data-theme-btn]").forEach((b) =>
  b.addEventListener("click", () => {
    app.theme = b.dataset.themeBtn;
    store.set("hq-theme", app.theme);
    applyTheme();
  })
);

$("list-btn").addEventListener("click", () => setView(app.view === "list" ? "3d" : "list"));

$("home-btn").addEventListener("click", goHome);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !$("login").hidden || $("report").open) return; // an open report closes itself
  if ($("shell").contains(document.activeElement)) return; // Esc belongs to PowerShell
  if (term.id && $("term").contains(document.activeElement)) { closeTerminal(); return; }
  if (app.selected || homeShown) goHome();
});

if (document.fonts?.ready) document.fonts.ready.then(drawSign);

// ---------- start ----------

applyTheme();
setView(app.view === "list" ? "list" : "3d");
render();
if (app.demo) startDemo();
else refresh();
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
