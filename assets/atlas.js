/* Skill Atlas – interactive star map. No dependencies, works from file:// and from `atlas.py serve`. */
(() => {
"use strict";

let DATA = JSON.parse(document.getElementById("atlas-data").textContent);
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const DAY = 86400000;

// ------------------------------------------------------------------ constants
const PALETTE = ["#8ea8ff", "#ff7eb8", "#5ee0c8", "#ffc857", "#c38bff", "#ff8a6b", "#6fd3ff", "#a6e86b",
                 "#ff9de2", "#ffd9a0", "#7fffd4", "#b0c4ff", "#f5a3ff", "#9fe870"];
const AGENT_COLORS = { Claude: "#e8875f", Codex: "#4ade80", Gemini: "#8ab4f8", "VS Code": "#3b9cff" };
const LAYER_NAMES = { personal: "个人", project: "项目", plugin: "插件", system: "系统自带", scheduled: "定时任务", archived: "已退役" };
const ROLE_NAMES = { workflow: "工作流", step: "工作流步骤", standalone: "独立 skill" };
const REL_NAMES = { calls: "调用", feeds: "衔接", overlaps: "功能相近", mentions: "文件提及" };
const BASIS_NAMES = { explicit: "文件写明", history: "历史对话", inferred: "AI 推测", manual: "手动" };
const GRAY = "#8a93ad";

// ------------------------------------------------------------------ state
const store = (() => { try { return JSON.parse(localStorage.getItem("skill-atlas-ui") || "{}"); } catch { return {}; } })();
const state = {
  view: store.view || "galaxy",
  agents: new Set(store.agents || ["Claude", "Codex", "Gemini", "VS Code", "none"]),
  layers: new Set(store.layers || ["personal", "project", "plugin", "system", "archived"]),
  rels: new Set(store.rels || ["calls", "feeds", "overlaps", "mentions"]),
  showHidden: !!store.showHidden,
  sideCollapsed: !!store.sideCollapsed,
  hover: null, selected: null, query: "", matches: new Set(), editing: false,
};
const saveUI = () => localStorage.setItem("skill-atlas-ui", JSON.stringify({
  view: state.view, agents: [...state.agents], layers: [...state.layers], rels: [...state.rels],
  showHidden: state.showHidden, sideCollapsed: state.sideCollapsed,
}));

// deterministic random so the map keeps its shape between visits
function hash(str) { let h = 2166136261; for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function rng(seed) { let s = seed || 1; return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return ((s >>> 0) % 100000) / 100000; }; }

// ------------------------------------------------------------------ model
let nodes = [], byId = new Map(), edges = [], cats = [], catById = new Map();
const refTime = () => Date.parse(DATA.generated_at) || Date.now();

function daysSince(iso) { return iso ? Math.max(0, Math.round((refTime() - Date.parse(iso)) / DAY)) : null; }
function recency(n) {
  const d = n.days;
  if (d === null) return 0.32;
  if (d <= 7) return 1; if (d <= 30) return 0.86; if (d <= 90) return 0.62; if (d <= 180) return 0.45; return 0.33;
}
function fmtDays(d) {
  if (d === null) return "从未使用";
  if (d === 0) return "当天";
  if (d < 31) return `${d} 天`;
  if (d < 365) return `${Math.round(d / 30)} 个月`;
  return `${(d / 365).toFixed(1)} 年`;
}
const fmtDate = (iso) => (iso ? iso.slice(0, 10) : "—");

function buildModel(keepPositions) {
  const old = byId;
  const catSizes = {};
  for (const s of DATA.skills) catSizes[s.category] = (catSizes[s.category] || 0) + 1;
  cats = [...DATA.categories].sort((a, b) => (catSizes[b.id] || 0) - (catSizes[a.id] || 0) || a.id.localeCompare(b.id));
  cats.forEach((c, i) => { c.color = c.id === "uncategorized" ? GRAY : PALETTE[i % PALETTE.length]; c.size = catSizes[c.id] || 0; });
  catById = new Map(cats.map((c) => [c.id, c]));
  nodes = DATA.skills.map((s) => {
    const prev = old.get(s.id);
    const cat = catById.get(s.category);
    const u = s.usage || {};
    const n = {
      id: s.id, s, cat, days: daysSince(u.last_used), uses: u.sessions || 0,
      color: s.layer === "system" ? GRAY : s.layer === "archived" ? "#6f7894" : (cat ? cat.color : GRAY),
      x: prev ? prev.x : 0, y: prev ? prev.y : 0, a: prev ? prev.a : 0, ta: 1,
      pos: { galaxy: { x: 0, y: 0 }, flow: { x: 0, y: 0 }, time: { x: 0, y: 0 } }, visible: true, phase: (hash(s.id) % 1000) / 159,
    };
    n.r = clamp(4.5 + 2.7 * Math.log2(1 + n.uses), 4.5, 17) * (s.layer === "system" ? 0.72 : 1);
    n.glow = recency(n) * (s.layer === "system" ? 0.6 : 1);
    return n;
  });
  byId = new Map(nodes.map((n) => [n.id, n]));
  edges = DATA.relations.filter((r) => byId.has(r.from) && byId.has(r.to)).map((r) => ({ ...r, a: byId.get(r.from), b: byId.get(r.to), alpha: 0 }));
  for (const n of nodes) {
    n.out = edges.filter((e) => e.a === n); n.inn = edges.filter((e) => e.b === n);
    n.role = n.s.role || (n.out.some((e) => e.type === "calls") ? "workflow" : n.inn.some((e) => e.type === "calls") ? "step" : "standalone");
  }
  if (!keepPositions) {
    applyFilters(true);
    for (const n of nodes) { const p = n.pos[state.view]; n.x = p.x; n.y = p.y; }
  } else applyFilters(false);
}

function nodePasses(n) {
  const s = n.s;
  if (s.hidden && !state.showHidden) return false;
  if (!state.layers.has(s.layer)) return false;
  const ag = s.agents.length ? s.agents : ["none"];
  return ag.some((a) => state.agents.has(a));
}

function applyFilters(initial) {
  for (const n of nodes) { n.visible = nodePasses(n); n.ta = n.visible ? 1 : 0; }
  for (const e of edges) e.visible = e.a.visible && e.b.visible && state.rels.has(e.type);
  layoutGalaxy(); layoutFlow(); layoutTime();
  renderSide(); updateStats(); updateFilterDot();
  if (!initial) setHint();
}

// ------------------------------------------------------------------ layouts
let galaxyCats = []; // {cat, x, y, R}
function layoutGalaxy() {
  const vis = nodes.filter((n) => n.visible);
  const groups = new Map();
  for (const n of vis) { const k = n.cat ? n.cat.id : "uncategorized"; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(n); }
  galaxyCats = cats.filter((c) => groups.has(c.id)).map((c, i) => {
    const R = 78 + 40 * Math.sqrt(groups.get(c.id).length);
    const ang = i * 2.39996, rad = 230 * Math.sqrt(i);
    return { cat: c, x: Math.cos(ang) * rad, y: Math.sin(ang) * rad * 0.82, R, nodes: groups.get(c.id) };
  });
  // relax category bubbles so they do not overlap
  for (let it = 0; it < 400; it++) {
    for (let i = 0; i < galaxyCats.length; i++) for (let j = i + 1; j < galaxyCats.length; j++) {
      const A = galaxyCats[i], B = galaxyCats[j];
      let dx = B.x - A.x, dy = B.y - A.y, d = Math.hypot(dx, dy) || 0.01;
      const min = A.R + B.R + 70;
      if (d < min) { const p = (min - d) / 2; dx /= d; dy /= d; A.x -= dx * p; A.y -= dy * p; B.x += dx * p; B.y += dy * p; }
    }
    for (const C of galaxyCats) { C.x *= 0.995; C.y *= 0.995; }
  }
  // stretch horizontally to match a wide screen; this only increases gaps, so nothing starts overlapping
  if (galaxyCats.length > 2) {
    const xs = galaxyCats.map((C) => C.x), ys = galaxyCats.map((C) => C.y);
    const w = Math.max(...xs) - Math.min(...xs) + 1, h = Math.max(...ys) - Math.min(...ys) + 1;
    const target = Math.max(1.1, (window.innerWidth - 320) / Math.max(300, window.innerHeight - 180));
    const f = clamp((target * h) / w, 1, 1.9);
    for (const C of galaxyCats) C.x *= f;
  }
  // place stars inside each nebula
  for (const C of galaxyCats) {
    const r = rng(hash(C.cat.id));
    C.nodes.sort((a, b) => (b.role === "workflow") - (a.role === "workflow") || b.r - a.r || a.id.localeCompare(b.id));
    C.nodes.forEach((n, i) => {
      const ang = r() * Math.PI * 2, rad = i === 0 ? 0 : (0.3 + 0.6 * r()) * C.R * 0.8;
      n.pos.galaxy = { x: C.x + Math.cos(ang) * rad, y: C.y + Math.sin(ang) * rad };
    });
  }
  const P = (n) => n.pos.galaxy;
  const gEdges = edges.filter((e) => e.visible && e.type !== "mentions");
  for (let it = 0; it < 360; it++) {
    const cool = 1 - it / 400;
    for (const C of galaxyCats) for (const n of C.nodes) {
      const p = P(n); const pull = n.role === "workflow" ? 0.05 : 0.018;
      p.x += (C.x - p.x) * pull * cool; p.y += (C.y - p.y) * pull * cool;
    }
    for (let i = 0; i < vis.length; i++) for (let j = i + 1; j < vis.length; j++) {
      const a = P(vis[i]), b = P(vis[j]);
      let dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 0.01;
      const min = vis[i].r + vis[j].r + (vis[i].cat === vis[j].cat ? 46 : 70);
      if (d < min) { const f = (min - d) / d * 0.5; a.x -= dx * f; a.y -= dy * f; b.x += dx * f; b.y += dy * f; }
    }
    for (const e of gEdges) {
      const a = P(e.a), b = P(e.b); const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 0.01;
      const rest = e.a.cat === e.b.cat ? 95 : 160, k = (e.type === "calls" ? 0.02 : 0.008) * cool;
      const f = (d - rest) * k / d; a.x += dx * f; a.y += dy * f; b.x -= dx * f; b.y -= dy * f;
    }
    for (const C of galaxyCats) for (const n of C.nodes) {
      const p = P(n); const dx = p.x - C.x, dy = p.y - C.y, d = Math.hypot(dx, dy);
      const lim = C.R - 12; if (d > lim) { p.x = C.x + dx / d * lim; p.y = C.y + dy / d * lim; }
    }
  }
}

let flowGroups = [], flowLoose = null;
function layoutFlow() {
  const vis = nodes.filter((n) => n.visible);
  const fe = edges.filter((e) => e.visible && (e.type === "calls" || e.type === "feeds"));
  const parent = new Map(vis.map((n) => [n, n]));
  const find = (x) => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)));
  for (const e of fe) parent.set(find(e.a), find(e.b));
  const comps = new Map();
  for (const n of vis) { n._inFlow = false; if (!fe.some((e) => e.a === n || e.b === n)) continue; const r = find(n); if (!comps.has(r)) comps.set(r, []); comps.get(r).push(n); }
  const GX = 250, GY = 92, PAD = 90;
  // 1. lay out each chain locally (columns = depth along calls/feeds)
  const groups = [...comps.values()].sort((a, b) => b.length - a.length).map((comp) => {
    const set = new Set(comp), ce = fe.filter((e) => set.has(e.a) && set.has(e.b));
    const depth = new Map(comp.map((n) => [n, 0]));
    for (let it = 0; it < comp.length; it++) for (const e of ce) if (depth.get(e.b) < depth.get(e.a) + 1 && depth.get(e.a) < comp.length) depth.set(e.b, depth.get(e.a) + 1);
    const cols = [];
    for (const n of comp) { const d = depth.get(n); (cols[d] = cols[d] || []).push(n); n._inFlow = true; }
    const row = new Map();
    cols.forEach((col, ci) => {
      if (!col) return;
      const bary = (n) => { const ps = ce.filter((e) => e.b === n).map((e) => row.get(e.a)).filter((v) => v !== undefined); return ps.length ? ps.reduce((s, v) => s + v, 0) / ps.length : 0; };
      col.sort((a, b) => (ci === 0 ? (b.role === "workflow") - (a.role === "workflow") || b.uses - a.uses : bary(a) - bary(b)));
      col.forEach((n, i) => row.set(n, i));
    });
    const maxRows = Math.max(...cols.map((c) => (c ? c.length : 0)));
    const local = new Map();
    cols.forEach((col, ci) => col && col.forEach((n, i) => local.set(n, { x: PAD + ci * GX, y: 78 + (i - (col.length - 1) / 2) * GY + ((maxRows - 1) * GY) / 2 })));
    const roots = cols[0] || [];
    const head = roots.find((n) => n.role === "workflow") || roots[0];
    return { local, w: (cols.length - 1) * GX + PAD * 2, h: (maxRows - 1) * GY + 136, color: head.color,
      title: `${ce.some((e) => e.type === "calls") ? "工作流" : "衔接链"} · ${head.s.title}`, sub: `${comp.length} 个 skill` };
  });
  // 2. masonry: drop each chain into the currently shortest column
  const ncol = Math.max(1, Math.min(3, groups.length));
  const colW = Math.max(300, ...groups.map((g) => g.w)) + 40;
  const colH = new Array(ncol).fill(0);
  flowGroups = [];
  for (const g of groups) {
    const c = colH.indexOf(Math.min(...colH));
    g.x = c * colW; g.y = colH[c];
    for (const [n, p] of g.local) n.pos.flow = { x: g.x + p.x, y: g.y + p.y };
    colH[c] += g.h + 40;
    flowGroups.push(g);
  }
  // 3. everything not in a chain goes into a faint grid below
  const loose = vis.filter((n) => !n._inFlow);
  loose.sort((a, b) => (a.cat?.id || "").localeCompare(b.cat?.id || "") || b.uses - a.uses);
  const totalW = groups.length ? ncol * colW - 40 : 1200;
  const per = Math.max(4, Math.floor((totalW - 40) / 150));
  const ly = (groups.length ? Math.max(...colH) + 30 : 0);
  loose.forEach((n, i) => { n.pos.flow = { x: 75 + (i % per) * 150, y: ly + 80 + Math.floor(i / per) * 88 }; });
  flowLoose = loose.length ? { x: 0, y: ly, w: Math.min(per, loose.length) * 150 + 20, h: Math.ceil(loose.length / per) * 88 + 64, n: loose.length } : null;
}

let timeLanes = [], timeAxis = null;
function layoutTime() {
  const vis = nodes.filter((n) => n.visible);
  const maxD = Math.max(365, ...vis.map((n) => n.days || 0));
  const W = 1500, X = (d) => W * (1 - Math.log1p(d) / Math.log1p(maxD));
  const NZ = { x0: -330, x1: -110, per: 4, dx: 55 };          // "never used" zone, a small grid
  timeAxis = { W, X, maxD, never: (NZ.x0 + NZ.x1) / 2, nz: NZ, label: -470 };
  timeLanes = [];
  let y = 0;
  const order = galaxyCats.length ? galaxyCats.map((g) => g.cat) : cats;
  for (const c of order) {
    const ln = vis.filter((n) => n.cat === c);
    if (!ln.length) continue;
    const never = ln.filter((n) => n.days === null).sort((a, b) => a.id.localeCompare(b.id));
    const used = ln.filter((n) => n.days !== null).sort((a, b) => b.days - a.days);
    never.forEach((n, i) => { n._tx = NZ.x0 + 30 + (i % NZ.per) * NZ.dx; n._row = Math.floor(i / NZ.per); });
    const rows = [];
    for (const n of used) {
      n._tx = X(n.days);
      let ri = rows.findIndex((last) => n._tx - last > 70);
      if (ri < 0) { rows.push(-1e9); ri = rows.length - 1; }
      rows[ri] = n._tx; n._row = ri;
    }
    const nrows = Math.max(1, rows.length, Math.ceil(never.length / NZ.per));
    const h = nrows * 44 + 34;
    ln.forEach((n) => { n.pos.time = { x: n._tx, y: y + 34 + n._row * 44 }; });
    timeLanes.push({ cat: c, y, h });
    y += h;
  }
  timeAxis.h = y;
}

// ------------------------------------------------------------------ canvas & camera
const cv = $("#sky"), ctx = cv.getContext("2d");
let W = 0, H = 0, DPR = 1;
const cam = { x: 0, y: 0, k: 1, tx: 0, ty: 0, tk: 1 };
const viewW = { galaxy: 1, flow: 0, time: 0 };
let bgCanvas = null;
const stars = [];

function resize() {
  DPR = Math.min(2, window.devicePixelRatio || 1);
  W = window.innerWidth; H = window.innerHeight;
  cv.width = W * DPR; cv.height = H * DPR;
  bgCanvas = document.createElement("canvas"); bgCanvas.width = cv.width; bgCanvas.height = cv.height;
  const b = bgCanvas.getContext("2d");
  const g = b.createRadialGradient(cv.width * 0.55, cv.height * 0.45, 0, cv.width * 0.55, cv.height * 0.45, Math.max(cv.width, cv.height) * 0.75);
  g.addColorStop(0, "#0d1736"); g.addColorStop(0.45, "#070c1e"); g.addColorStop(1, "#020309");
  b.fillStyle = g; b.fillRect(0, 0, cv.width, cv.height);
  const g2 = b.createRadialGradient(cv.width * 0.15, cv.height * 0.9, 0, cv.width * 0.15, cv.height * 0.9, cv.width * 0.5);
  g2.addColorStop(0, "rgba(120,60,160,0.16)"); g2.addColorStop(1, "rgba(0,0,0,0)");
  b.fillStyle = g2; b.fillRect(0, 0, cv.width, cv.height);
  const g3 = b.createRadialGradient(cv.width * 0.9, cv.height * 0.1, 0, cv.width * 0.9, cv.height * 0.1, cv.width * 0.45);
  g3.addColorStop(0, "rgba(40,90,170,0.14)"); g3.addColorStop(1, "rgba(0,0,0,0)");
  b.fillStyle = g3; b.fillRect(0, 0, cv.width, cv.height);
  if (!stars.length) {
    const r = rng(7);
    for (let i = 0; i < 520; i++) stars.push({ x: r(), y: r(), z: 0.15 + r() * 0.85, s: r() < 0.06 ? 1.6 : 0.5 + r() * 0.8, ph: r() * 6.28, sp: 0.5 + r() * 2, hue: r() < 0.15 ? "#ffd9b0" : r() < 0.3 ? "#b8c8ff" : "#ffffff" });
  }
}
window.addEventListener("resize", resize);

const toScreen = (x, y) => [(x - cam.x) * cam.k + W / 2 - panelShift(), (y - cam.y) * cam.k + H / 2];
const toWorld = (sx, sy) => [(sx - W / 2 + panelShift()) / cam.k + cam.x, (sy - H / 2) / cam.k + cam.y];
function panelShift() { return state.selected ? Math.min(210, W * 0.18) : 0; }

const sprites = new Map();
function glowSprite(color) {
  if (sprites.has(color)) return sprites.get(color);
  const c = document.createElement("canvas"); c.width = c.height = 128;
  const g = c.getContext("2d"), gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, "rgba(255,255,255,1)"); gr.addColorStop(0.08, color); gr.addColorStop(0.28, hexA(color, 0.35));
  gr.addColorStop(0.6, hexA(color, 0.08)); gr.addColorStop(1, hexA(color, 0));
  g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  sprites.set(color, c); return c;
}
const nebulae = new Map();
function nebulaSprite(cat) {
  if (nebulae.has(cat.id)) return nebulae.get(cat.id);
  const c = document.createElement("canvas"); c.width = c.height = 512;
  const g = c.getContext("2d"), r = rng(hash(cat.id) + 3);
  g.globalCompositeOperation = "lighter";
  for (let i = 0; i < 7; i++) {
    const x = 256 + (r() - 0.5) * 160, y = 256 + (r() - 0.5) * 160, rad = 90 + r() * 120;
    const gr = g.createRadialGradient(x, y, 0, x, y, rad);
    gr.addColorStop(0, hexA(cat.color, 0.16 + r() * 0.08)); gr.addColorStop(0.55, hexA(cat.color, 0.05)); gr.addColorStop(1, hexA(cat.color, 0));
    g.fillStyle = gr; g.fillRect(0, 0, 512, 512);
  }
  for (let i = 0; i < 90; i++) { // dust
    const a = r() * 6.28, d = Math.pow(r(), 0.7) * 200;
    g.fillStyle = hexA(r() < 0.5 ? "#ffffff" : cat.color, 0.15 + r() * 0.35);
    g.beginPath(); g.arc(256 + Math.cos(a) * d, 256 + Math.sin(a) * d, r() * 1.3, 0, 6.28); g.fill();
  }
  // soft circular mask so no blob is ever cut off by the square sprite edge
  g.globalCompositeOperation = "destination-in";
  const mask = g.createRadialGradient(256, 256, 0, 256, 256, 256);
  mask.addColorStop(0, "rgba(0,0,0,1)"); mask.addColorStop(0.6, "rgba(0,0,0,0.85)"); mask.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = mask; g.fillRect(0, 0, 512, 512);
  nebulae.set(cat.id, c); return c;
}
function hexA(hex, a) {
  const h = hex.replace("#", ""); const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// ------------------------------------------------------------------ render loop
let T = 0, last = performance.now();
function frame(now) {
  const dt = Math.min(50, now - last); last = now; T += dt / 1000;
  const ease = 1 - Math.pow(0.0015, dt / 1000);
  cam.x = lerp(cam.x, cam.tx, ease); cam.y = lerp(cam.y, cam.ty, ease); cam.k = lerp(cam.k, cam.tk, ease);
  for (const v of ["galaxy", "flow", "time"]) viewW[v] = lerp(viewW[v], state.view === v ? 1 : 0, ease * 0.9);
  const move = 1 - Math.pow(0.004, dt / 1000);
  for (const n of nodes) {
    const p = n.pos[state.view];
    const drift = state.view === "galaxy" ? 2.2 : 0;
    n.x = lerp(n.x, p.x + Math.sin(T * 0.4 + n.phase) * drift, move);
    n.y = lerp(n.y, p.y + Math.cos(T * 0.33 + n.phase * 1.3) * drift, move);
    n.a = lerp(n.a, n.ta, move);
  }
  draw();
  requestAnimationFrame(frame);
}

function focusSet() {
  const f = state.selected || state.hover;
  if (!f) return null;
  const s = new Set([f]);
  for (const e of edges) if (e.visible) { if (e.a === f) s.add(e.b); if (e.b === f) s.add(e.a); }
  return s;
}

function draw() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(bgCanvas, 0, 0);
  ctx.scale(DPR, DPR);
  drawStars();
  ctx.save();
  ctx.translate(W / 2 - panelShift(), H / 2); ctx.scale(cam.k, cam.k); ctx.translate(-cam.x, -cam.y);
  if (viewW.galaxy > 0.02) drawNebulae(viewW.galaxy);
  if (viewW.flow > 0.02) drawFlowFrames(viewW.flow);
  if (viewW.time > 0.02) drawTimeAxis(viewW.time);
  const focus = focusSet();
  drawEdges(focus);
  drawNodes(focus);
  ctx.restore();
  drawLabels(focus);
}

function drawStars() {
  for (const s of stars) {
    const px = ((s.x * W - cam.x * cam.k * 0.04 * s.z) % W + W) % W;
    const py = ((s.y * H - cam.y * cam.k * 0.04 * s.z) % H + H) % H;
    const a = (0.25 + 0.55 * s.z) * (0.65 + 0.35 * Math.sin(T * s.sp + s.ph));
    ctx.globalAlpha = a; ctx.fillStyle = s.hue;
    ctx.fillRect(px, py, s.s, s.s);
  }
  ctx.globalAlpha = 1;
}

function drawNebulae(w) {
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  for (const C of galaxyCats) {
    const img = nebulaSprite(C.cat), size = C.R * 2.9;
    const breathe = 1 + Math.sin(T * 0.25 + hash(C.cat.id) % 7) * 0.025;
    ctx.save(); ctx.translate(C.x, C.y); ctx.rotate(T * 0.012 + (hash(C.cat.id) % 628) / 100); ctx.scale(breathe, breathe);
    const dimmed = state.region && state.region.cat && state.region.cat.id !== C.cat.id ? 0.45 : 1;
    C._glow = lerp(C._glow || 0, state.hoverRegion === C ? 1 : 0, 0.15);
    ctx.globalAlpha = 0.95 * w * dimmed;
    ctx.drawImage(img, -size / 2, -size / 2, size, size);
    if (C._glow > 0.02) { ctx.globalAlpha = 0.5 * w * C._glow; ctx.drawImage(img, -size / 2, -size / 2, size, size); }
    ctx.restore();
  }
  ctx.restore();
  // boundary rings: faint dotted, solid and bright under the mouse
  ctx.save();
  for (const C of galaxyCats) {
    const g = C._glow || 0;
    ctx.globalAlpha = (0.16 + 0.5 * g) * w; ctx.strokeStyle = C.cat.color; ctx.lineWidth = (1 + g) / cam.k;
    ctx.setLineDash(g > 0.5 ? [] : [2 / cam.k, 9 / cam.k]);
    ctx.beginPath(); ctx.arc(C.x, C.y, C.R + 6 + g * 4, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.restore();
}

function roundRect(x, y, w, h, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function drawFlowFrames(w) {
  ctx.save();
  for (const g of flowGroups) {
    ctx.globalAlpha = w;
    const grd = ctx.createLinearGradient(g.x, g.y, g.x + g.w, g.y + g.h);
    grd.addColorStop(0, hexA(g.color, 0.10)); grd.addColorStop(1, "rgba(120,140,255,0.03)");
    ctx.fillStyle = grd; roundRect(g.x, g.y, g.w, g.h, 22); ctx.fill();
    const hov = state.hoverRegion === g;
    ctx.strokeStyle = hexA(g.color, hov ? 0.9 : 0.35); ctx.lineWidth = (hov ? 2 : 1) / cam.k; ctx.stroke();
  }
  if (flowLoose) {
    ctx.globalAlpha = w * 0.8; ctx.strokeStyle = "rgba(150,165,220,0.18)"; ctx.setLineDash([4 / cam.k, 6 / cam.k]);
    roundRect(flowLoose.x, flowLoose.y, flowLoose.w, flowLoose.h, 22); ctx.stroke();
  }
  ctx.restore();
}
function drawTimeAxis(w) {
  if (!timeAxis) return;
  const { X, maxD, nz, W: AW, h, label } = timeAxis;
  ctx.save(); ctx.globalAlpha = w;
  const left = label - 10;
  for (const L of timeLanes) {
    const grd = ctx.createLinearGradient(left, 0, AW + 60, 0);
    grd.addColorStop(0, hexA(L.cat.color, 0.03)); grd.addColorStop(1, hexA(L.cat.color, 0.1));
    ctx.fillStyle = grd; ctx.fillRect(left, L.y + 4, AW + 70 - left, L.h - 8);
    ctx.fillStyle = L.cat.color; ctx.globalAlpha = w * 0.9; ctx.fillRect(left, L.y + 4, 2 / cam.k, L.h - 8); ctx.globalAlpha = w;
  }
  // the "never used" zone
  ctx.fillStyle = "rgba(255,150,120,0.05)"; ctx.fillRect(nz.x0, -10, nz.x1 - nz.x0, h + 14);
  ctx.strokeStyle = "rgba(255,170,140,0.25)"; ctx.lineWidth = 1 / cam.k; ctx.setLineDash([3 / cam.k, 5 / cam.k]);
  ctx.strokeRect(nz.x0, -10, nz.x1 - nz.x0, h + 14); ctx.setLineDash([]);
  ctx.strokeStyle = "rgba(170,185,255,0.13)";
  const ticks = [[0, "刷新当天"], [7, "1 周"], [30, "1 个月"], [90, "3 个月"], [180, "半年"], [365, "1 年"], [730, "2 年"]].filter((t) => t[0] <= maxD);
  for (const [d] of ticks) { const x = X(d); ctx.beginPath(); ctx.moveTo(x, -26); ctx.lineTo(x, h + 6); ctx.stroke(); }
  // arrow of time
  ctx.strokeStyle = "rgba(200,210,255,0.35)"; ctx.beginPath(); ctx.moveTo(-40, -40); ctx.lineTo(AW + 40, -40); ctx.stroke();
  ctx.fillStyle = "rgba(200,210,255,0.5)"; ctx.beginPath(); ctx.moveTo(AW + 48, -40); ctx.lineTo(AW + 36, -45); ctx.lineTo(AW + 36, -35); ctx.fill();
  ctx.restore();
  timeAxis.ticks = ticks;
}

function bezier(e) {
  const a = e.a, b = e.b;
  const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
  const fw = viewW.flow;
  const bend = 0.18 * (1 - fw);
  const mx = (a.x + b.x) / 2 - dy * bend, my = (a.y + b.y) / 2 + dx * bend;
  const c1 = { x: lerp(lerp(a.x, mx, 0.66), a.x + dx * 0.5, fw), y: lerp(lerp(a.y, my, 0.66), a.y, fw) };
  const c2 = { x: lerp(lerp(b.x, mx, 0.66), b.x - dx * 0.5, fw), y: lerp(lerp(b.y, my, 0.66), b.y, fw) };
  return { p0: a, c1, c2, p3: b, d };
}
function bz(B, t) {
  const u = 1 - t;
  return {
    x: u * u * u * B.p0.x + 3 * u * u * t * B.c1.x + 3 * u * t * t * B.c2.x + t * t * t * B.p3.x,
    y: u * u * u * B.p0.y + 3 * u * u * t * B.c1.y + 3 * u * t * t * B.c2.y + t * t * t * B.p3.y,
  };
}

function drawEdges(focus) {
  ctx.save();
  ctx.lineCap = "round";
  for (const e of edges) {
    const target = e.visible ? 1 : 0;
    e.alpha = lerp(e.alpha, target, 0.12);
    if (e.alpha < 0.02) continue;
    const on = focus ? focus.has(e.a) && focus.has(e.b) && (e.a === (state.selected || state.hover) || e.b === (state.selected || state.hover)) : true;
    const base = { calls: 0.75, feeds: 0.55, overlaps: 0.3, mentions: 0.22 }[e.type];
    const alpha = e.alpha * Math.min(e.a.a, e.b.a) * (focus ? (on ? 1 : 0.04 * (1 - viewW.time)) : base * (1 - viewW.time * 0.9));
    if (alpha < 0.01) continue;
    const B = bezier(e);
    const grad = ctx.createLinearGradient(e.a.x, e.a.y, e.b.x, e.b.y);
    grad.addColorStop(0, hexA(e.a.color, 1)); grad.addColorStop(1, hexA(e.b.color, 1));
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = e.type === "overlaps" || e.type === "mentions" ? "rgba(220,228,255,1)" : grad;
    ctx.lineWidth = ({ calls: 1.8, feeds: 1.4, overlaps: 1.1, mentions: 1 }[e.type] * (on && focus ? 1.5 : 1)) / Math.sqrt(cam.k);
    ctx.setLineDash(e.type === "feeds" ? [7, 7] : e.type === "overlaps" ? [1.5, 6] : e.type === "mentions" ? [1, 8] : []);
    ctx.lineDashOffset = e.type === "feeds" ? -T * 22 : 0;
    ctx.beginPath(); ctx.moveTo(B.p0.x, B.p0.y); ctx.bezierCurveTo(B.c1.x, B.c1.y, B.c2.x, B.c2.y, B.p3.x, B.p3.y); ctx.stroke();
    ctx.setLineDash([]);
    if (e.type === "calls" || e.type === "feeds") {
      // arrow head just outside the target star
      const tEnd = clamp(1 - (e.b.r + 8) / B.d, 0.5, 0.98), p = bz(B, tEnd), q = bz(B, tEnd - 0.03);
      const ang = Math.atan2(p.y - q.y, p.x - q.x), s = 6.5;
      ctx.fillStyle = e.b.color;
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x - Math.cos(ang - 0.45) * s, p.y - Math.sin(ang - 0.45) * s);
      ctx.lineTo(p.x - Math.cos(ang + 0.45) * s, p.y - Math.sin(ang + 0.45) * s); ctx.closePath(); ctx.fill();
      // flowing sparks
      const n = e.type === "calls" ? 3 : 1, speed = 90 / Math.max(80, B.d);
      ctx.globalCompositeOperation = "lighter";
      for (let i = 0; i < n; i++) {
        const t = ((T * speed + i / n + (hash(e.from + e.to) % 100) / 100) % 1);
        const pt = bz(B, t), sp = glowSprite(e.a.color), sz = e.type === "calls" ? 16 : 11;
        ctx.globalAlpha = alpha * Math.sin(Math.PI * t);
        ctx.drawImage(sp, pt.x - sz / 2, pt.y - sz / 2, sz, sz);
      }
      ctx.globalCompositeOperation = "source-over";
    }
  }
  ctx.restore();
}

function drawNodes(focus) {
  const f0 = state.selected || state.hover;
  ctx.save();
  for (const n of nodes) {
    if (n.a < 0.02) continue;
    const dim = focus && !focus.has(n) ? 0.13 : 1;
    const qdim = state.query && !state.matches.has(n) ? 0.18 : 1;
    const A = n.a * dim * qdim;
    const tw = 0.88 + 0.12 * Math.sin(T * 1.7 + n.phase * 3);
    const archived = n.s.layer === "archived";
    // glow
    if (n.days !== null && !archived) {
      ctx.globalCompositeOperation = "lighter";
      const g = glowSprite(n.color), size = n.r * (6.5 + n.glow * 5) * (n === f0 ? 1.25 : 1);
      ctx.globalAlpha = A * n.glow * tw;
      ctx.drawImage(g, n.x - size / 2, n.y - size / 2, size, size);
      ctx.globalCompositeOperation = "source-over";
    }
    // core
    ctx.globalAlpha = A;
    if (n.days === null || archived) {
      ctx.strokeStyle = n.color; ctx.lineWidth = 1.3; ctx.setLineDash(archived ? [2, 3] : [3, 3]);
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r * 0.85, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
      ctx.globalAlpha = A * 0.55; ctx.fillStyle = n.color; ctx.beginPath(); ctx.arc(n.x, n.y, n.r * 0.28, 0, 6.29); ctx.fill();
    } else {
      const gr = ctx.createRadialGradient(n.x - n.r * 0.25, n.y - n.r * 0.25, 0, n.x, n.y, n.r * 0.75);
      gr.addColorStop(0, "#ffffff"); gr.addColorStop(0.5, hexA(n.color, 0.95)); gr.addColorStop(1, hexA(n.color, 0.5 + 0.5 * n.glow));
      ctx.globalAlpha = A * (0.45 + 0.55 * n.glow);
      ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(n.x, n.y, n.r * 0.62, 0, Math.PI * 2); ctx.fill();
    }
    // workflow orbit
    if (n.role === "workflow") {
      ctx.globalAlpha = A * 0.75; ctx.strokeStyle = "#ffd27a"; ctx.lineWidth = 1;
      ctx.save(); ctx.translate(n.x, n.y); ctx.rotate(-0.4);
      ctx.beginPath(); ctx.ellipse(0, 0, n.r * 2.3, n.r * 1.05, 0, 0, Math.PI * 2); ctx.stroke();
      const t = T * 1.2 + n.phase;
      ctx.fillStyle = "#fff6d8"; ctx.beginPath(); ctx.arc(Math.cos(t) * n.r * 2.3, Math.sin(t) * n.r * 1.05, 2.2, 0, 6.29); ctx.fill();
      ctx.restore();
    }
    // agents as tiny satellites
    const ags = n.s.agents;
    ags.forEach((ag, i) => {
      const ang = -Math.PI / 2 + (i - (ags.length - 1) / 2) * 0.55 + Math.PI;
      ctx.globalAlpha = A * 0.9; ctx.fillStyle = AGENT_COLORS[ag] || "#ccc";
      ctx.beginPath(); ctx.arc(n.x + Math.cos(ang) * (n.r + 5), n.y + Math.sin(ang) * (n.r + 5), 1.7, 0, 6.29); ctx.fill();
    });
    // selection / search rings
    if (n === state.selected) {
      ctx.globalAlpha = n.a * (0.6 + 0.4 * Math.sin(T * 3)); ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 10 + Math.sin(T * 3) * 1.5, 0, 6.29); ctx.stroke();
    } else if (state.query && state.matches.has(n)) {
      const p = (T * 0.8 + n.phase) % 1;
      ctx.globalAlpha = n.a * (1 - p) * 0.8; ctx.strokeStyle = "#ff9fd5"; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 4 + p * 22, 0, 6.29); ctx.stroke();
    }
    if (n.s.hidden) { ctx.globalAlpha = A * 0.7; ctx.strokeStyle = "#ff6b8a"; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(n.x - n.r, n.y + n.r); ctx.lineTo(n.x + n.r, n.y - n.r); ctx.stroke(); }
  }
  ctx.restore();
}

function drawLabels(focus) {
  ctx.save();
  ctx.textAlign = "center"; ctx.textBaseline = "top";
  const k = cam.k;
  const placed = []; // screen boxes already used by text, to keep labels from overlapping
  // category titles
  if (viewW.galaxy > 0.05) {
    for (const C of galaxyCats) {
      const [sx, sy] = toScreen(C.x, C.y - C.R - 8);
      ctx.globalAlpha = viewW.galaxy * (focus ? 0.35 : 0.95);
      ctx.font = `600 ${clamp(13 * Math.sqrt(k), 11, 19)}px ${getComputedStyle(document.body).fontFamily}`;
      if ("letterSpacing" in ctx) ctx.letterSpacing = "3px";
      ctx.fillStyle = C.cat.color; ctx.shadowColor = C.cat.color; ctx.shadowBlur = 14;
      ctx.fillText(C.cat.name, sx, sy - 20);
      const cw = ctx.measureText(C.cat.name).width;
      placed.push([sx - cw / 2 - 4, sy - 22, cw + 8, 34]);
      ctx.shadowBlur = 0; if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
      ctx.font = `400 11px ${getComputedStyle(document.body).fontFamily}`; ctx.fillStyle = "rgba(200,210,255,0.5)";
      ctx.fillText(`${C.nodes.length} 颗`, sx, sy - 2);
    }
  }
  if (viewW.flow > 0.05) {
    ctx.textAlign = "left";
    for (const g of flowGroups) {
      const [sx, sy] = toScreen(g.x + 18, g.y + 14);
      ctx.globalAlpha = viewW.flow; ctx.font = `600 13px ${fontFam()}`; ctx.fillStyle = g.color; ctx.fillText(g.title, sx, sy);
      ctx.font = `11px ${fontFam()}`; ctx.fillStyle = "rgba(200,210,255,0.5)"; ctx.fillText(g.sub, sx, sy + 18);
    }
    if (flowLoose) {
      const [sx, sy] = toScreen(flowLoose.x + 18, flowLoose.y + 14);
      ctx.globalAlpha = viewW.flow * 0.8; ctx.font = `500 12px ${fontFam()}`; ctx.fillStyle = "rgba(200,210,255,0.6)";
      ctx.fillText(`未串联的 skill · ${flowLoose.n}`, sx, sy);
    }
    ctx.textAlign = "center";
  }
  if (viewW.time > 0.05 && timeAxis && timeAxis.ticks) {
    ctx.globalAlpha = viewW.time; ctx.font = `11px ${fontFam()}`; ctx.fillStyle = "rgba(200,210,255,0.65)";
    for (const [d, lab] of timeAxis.ticks) { const [sx, sy] = toScreen(timeAxis.X(d), -26); ctx.fillText(lab, sx, sy - 16); }
    const [nx, ny] = toScreen(timeAxis.never, -26); ctx.fillStyle = "rgba(255,180,150,0.8)"; ctx.fillText("从未使用", nx, ny - 16);
    const [ax, ay] = toScreen(timeAxis.W / 2, -40); ctx.fillStyle = "rgba(200,210,255,0.45)"; ctx.fillText("← 越久没用　　　　　　　上次使用时间　　　　　　　最近用过 →", ax, ay - 34);
    ctx.textAlign = "left";
    for (const L of timeLanes) {
      const [sx, sy] = toScreen(timeAxis.label, L.y + 12);
      ctx.fillStyle = L.cat.color; ctx.font = `600 12px ${fontFam()}`; ctx.fillText(L.cat.name, sx, sy);
    }
    ctx.textAlign = "center";
  }
  // star names
  ctx.font = `500 12px ${fontFam()}`;
  const fsel = state.selected || state.hover;
  const order = [...nodes].sort((a, b) => (b === fsel) - (a === fsel) || b.r - a.r);
  for (const n of order) {
    if (n.a < 0.15) continue;
    const important = n === fsel || (focus && focus.has(n)) || (state.query && state.matches.has(n));
    const minor = n.s.layer === "system" || n.s.layer === "archived" || n.s.layer === "scheduled";
    const inFlowChain = state.view === "flow" && n._inFlow;
    if (!important && (k < 0.28 || (minor && !inFlowChain && k < 0.75))) continue;
    if (focus && !focus.has(n) && !important) continue;
    const [sx, sy] = toScreen(n.x, n.y);
    if (sx < -100 || sx > W + 100 || sy < -50 || sy > H + 50) continue;
    const text = n.s.title.length > 16 ? n.s.title.slice(0, 15) + "…" : n.s.title;
    const tw = ctx.measureText(text).width, below = sy + n.r * k * 0.7 + 7, above = sy - n.r * k * 0.7 - 24;
    const hits = (b) => placed.some((p) => p[0] < b[0] + b[2] && b[0] < p[0] + p[2] && p[1] < b[1] + b[3] && b[1] < p[1] + p[3]);
    // try below, above, then further below; unimportant labels give up, important ones take the last slot
    let y = null;
    for (const cand of [below, above, below + 18, above - 18]) {
      if (!hits([sx - tw / 2 - 3, cand - 2, tw + 6, 17])) { y = cand; break; }
    }
    if (y === null) { if (!important) continue; y = below + 36; }
    const box = [sx - tw / 2 - 3, y - 2, tw + 6, 17];
    placed.push(box);
    const qdim = state.query && !state.matches.has(n) ? 0.25 : 1;
    ctx.globalAlpha = n.a * qdim * (important ? 1 : n.s.layer === "system" ? 0.5 : 0.62 + 0.38 * n.glow);
    ctx.fillStyle = "rgba(3,5,14,0.55)"; ctx.fillRect(box[0], box[1], box[2], box[3]);
    ctx.fillStyle = n === fsel ? "#ffffff" : "#dfe5ff";
    ctx.fillText(text, sx, y);
  }
  ctx.restore();
}
let _ff = null; const fontFam = () => (_ff = _ff || getComputedStyle(document.body).fontFamily);

// ------------------------------------------------------------------ camera helpers
function bounds(list, nodesOnly) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of list) { const p = n.pos[state.view]; x0 = Math.min(x0, p.x - 40); y0 = Math.min(y0, p.y - 40); x1 = Math.max(x1, p.x + 40); y1 = Math.max(y1, p.y + 40); }
  if (nodesOnly) return [x0, y0, x1, y1];
  if (state.view === "galaxy") for (const C of galaxyCats) { x0 = Math.min(x0, C.x - C.R); x1 = Math.max(x1, C.x + C.R); y0 = Math.min(y0, C.y - C.R - 40); y1 = Math.max(y1, C.y + C.R); }
  if (state.view === "flow") { for (const g of flowGroups) { x0 = Math.min(x0, g.x); y0 = Math.min(y0, g.y); x1 = Math.max(x1, g.x + g.w); y1 = Math.max(y1, g.y + g.h); } if (flowLoose) { x1 = Math.max(x1, flowLoose.x + flowLoose.w); y1 = Math.max(y1, flowLoose.y + flowLoose.h); } }
  if (state.view === "time" && timeAxis) { x0 = Math.min(x0, timeAxis.label - 20); x1 = Math.max(x1, timeAxis.W + 60); y0 = Math.min(y0, -110); y1 = Math.max(y1, timeAxis.h); }
  return [x0, y0, x1, y1];
}
function setRegion(R) {
  state.region = R;
  const b = $("#back");
  if (R) $("span", b).textContent = `返回全图 · 当前：${R.cat ? R.cat.name : R.title}`;
  b.classList.toggle("hidden", !R);
}
function fit(list) {
  setRegion(null);
  list = list || nodes.filter((n) => n.visible);
  if (!list.length) return;
  zoomToRect(...bounds(list));
}
function zoomToRect(x0, y0, x1, y1, maxK = 2.2) {
  const sideW = state.sideCollapsed || W < 1000 ? 0 : 250, availW = W - sideW - (state.selected ? 420 : 0) - 60, availH = H - 170;
  cam.tk = clamp(Math.min(availW / (x1 - x0), availH / (y1 - y0)), 0.18, maxK);
  cam.tx = (x0 + x1) / 2 - (sideW / 2) / cam.tk; cam.ty = (y0 + y1) / 2 - 10 / cam.tk;
}
// zoom into one nebula (galaxy view) or one chain frame (flow view)
function zoomToRegion(R) {
  setRegion(R);
  if (R.cat) {
    // frame the stars themselves (plus room for labels and the galaxy title), not the whole glow
    const list = R.nodes.filter((n) => n.visible);
    let [x0, y0, x1, y1] = list.length ? bounds(list, true) : [R.x - 60, R.y - 60, R.x + 60, R.y + 60];
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, hw = Math.max((x1 - x0) / 2 + 60, 150), hh = Math.max((y1 - y0) / 2 + 40, 110);
    zoomToRect(cx - hw, cy - hh, cx + hw, cy + hh, 3.2);
  }
  else zoomToRect(R.x - 20, R.y - 20, R.x + R.w + 20, R.y + R.h + 20, 2.4);
}
function regionAt(sx, sy) {
  const [wx, wy] = toWorld(sx, sy);
  if (state.view === "galaxy" && viewW.galaxy > 0.5) {
    let best = null, bd = Infinity;
    for (const C of galaxyCats) { const d = Math.hypot(wx - C.x, wy - C.y) / (C.R + 24); if (d < 1 && d < bd) { best = C; bd = d; } }
    return best;
  }
  if (state.view === "flow" && viewW.flow > 0.5) return flowGroups.find((g) => wx >= g.x && wx <= g.x + g.w && wy >= g.y && wy <= g.y + g.h) || null;
  return null;
}
function flyTo(n, k) {
  const p = n.pos[state.view];
  cam.tk = Math.max(cam.k, k || 1.35); cam.tx = p.x; cam.ty = p.y;
}

// ------------------------------------------------------------------ interaction
let drag = null;
function pick(sx, sy) {
  const [wx, wy] = toWorld(sx, sy);
  let best = null, bd = Infinity;
  for (const n of nodes) {
    if (n.a < 0.3) continue;
    const d = Math.hypot(n.x - wx, n.y - wy), lim = Math.max(n.r + 6, 16 / cam.k);
    if (d < lim && d < bd) { best = n; bd = d; }
  }
  return best;
}
cv.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, y: e.clientY, cx: cam.tx, cy: cam.ty, moved: false }; cv.setPointerCapture(e.pointerId); });
cv.addEventListener("pointermove", (e) => {
  if (drag) {
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.hypot(dx, dy) > 4) { drag.moved = true; cv.classList.add("dragging"); }
    if (drag.moved) { cam.tx = drag.cx - dx / cam.k; cam.ty = drag.cy - dy / cam.k; cam.x = cam.tx; cam.y = cam.ty; }
    hideTip(); return;
  }
  const n = pick(e.clientX, e.clientY);
  if (n !== state.hover) state.hover = n;
  const R = n ? null : regionAt(e.clientX, e.clientY);
  state.hoverRegion = R && R !== state.region ? R : null;
  cv.classList.toggle("pointing", !!n || !!state.hoverRegion);
  if (n) showTip(n, e.clientX, e.clientY);
  else if (state.hoverRegion) showRegionTip(state.hoverRegion, e.clientX, e.clientY);
  else hideTip();
});
cv.addEventListener("pointerup", (e) => {
  cv.classList.remove("dragging");
  if (drag && !drag.moved) {
    const n = pick(e.clientX, e.clientY);
    if (n) select(n);
    else {
      const R = regionAt(e.clientX, e.clientY);
      if (state.selected) select(null);
      if (R && R !== state.region) { zoomToRegion(R); state.hoverRegion = null; hideTip(); cv.classList.remove("pointing"); }
    }
  }
  drag = null;
});
cv.addEventListener("pointerleave", () => { state.hover = null; state.hoverRegion = null; hideTip(); });
cv.addEventListener("dblclick", (e) => { if (!pick(e.clientX, e.clientY)) fit(); });
cv.addEventListener("wheel", (e) => {
  e.preventDefault();
  const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.0016));
  const [wx, wy] = toWorld(e.clientX, e.clientY);
  const nk = clamp(cam.tk * factor, 0.15, 4.5);
  cam.tx = wx - (e.clientX - W / 2 + panelShift()) / nk; cam.ty = wy - (e.clientY - H / 2) / nk; cam.tk = nk;
  cam.k = lerp(cam.k, nk, 0.6); cam.x = lerp(cam.x, cam.tx, 0.6); cam.y = lerp(cam.y, cam.ty, 0.6);
}, { passive: false });

const tip = $("#tip");
function showTip(n, x, y) {
  const u = n.s.usage || {};
  tip.innerHTML = `<b>${esc(n.s.title)}</b><span class="id">${esc(n.id)}</span><p>${esc(n.s.what)}</p>
    <div class="when">${n.days === null ? "从未使用" : `上次使用 ${fmtDate(u.last_used)} · 已 ${fmtDays(n.days)}`}${u.sessions ? ` · 用过 ${u.sessions} 次` : ""}</div>`;
  tip.classList.remove("hidden");
  const r = tip.getBoundingClientRect();
  tip.style.left = clamp(x + 16, 8, W - r.width - 8) + "px"; tip.style.top = clamp(y + 14, 8, H - r.height - 8) + "px";
}
function showRegionTip(R, x, y) {
  if (R.cat) {
    const used = R.nodes.filter((n) => n.days !== null && n.days <= 30).length;
    tip.innerHTML = `<b style="color:${R.cat.color}">${esc(R.cat.name)}</b><span class="id">${R.nodes.length} 颗星</span>
      ${R.cat.blurb ? `<p>${esc(R.cat.blurb)}</p>` : ""}<div class="when">近 30 天用过 ${used} 个 · 点击放大这个星系</div>`;
  } else {
    tip.innerHTML = `<b style="color:${R.color}">${esc(R.title)}</b><span class="id">${esc(R.sub)}</span><div class="when">点击放大这条流程</div>`;
  }
  tip.classList.remove("hidden");
  const r = tip.getBoundingClientRect();
  tip.style.left = clamp(x + 16, 8, W - r.width - 8) + "px"; tip.style.top = clamp(y + 14, 8, H - r.height - 8) + "px";
}
function hideTip() { tip.classList.add("hidden"); }

window.addEventListener("keydown", (e) => {
  if (e.target.matches("input, textarea, select")) { if (e.key === "Escape") e.target.blur(); return; }
  if (e.key === "/") { e.preventDefault(); $("#q").focus(); }
  else if (e.key === "Escape") { if (state.query) setQuery(""); else if (state.selected) select(null); else fit(); closeFilters(); }
  else if (e.key === "1") setView("galaxy"); else if (e.key === "2") setView("flow"); else if (e.key === "3") setView("time");
  else if (e.key === "f" || e.key === "F") fit();
});

$("#back").addEventListener("click", () => fit());
$$("#zoom button").forEach((b) => b.addEventListener("click", () => {
  if (b.dataset.z === "fit") fit(); else cam.tk = clamp(cam.tk * (b.dataset.z === "in" ? 1.35 : 1 / 1.35), 0.15, 4.5);
}));

function setView(v) {
  if (state.view === v) return;
  state.view = v; saveUI();
  $$("#views button").forEach((b) => b.classList.toggle("on", b.dataset.view === v));
  setHint();
  if (state.selected && state.selected.visible) { fit(); setTimeout(() => flyTo(state.selected, cam.tk), 0); } else fit();
}
$$("#views button").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
function setHint() {
  const h = $("#hint");
  if (state.view === "flow" && !flowGroups.length) {
    h.innerHTML = "还没有发现串起来的 skill。<br>工作流 skill 调用步骤 skill、或一个 skill 的产出交给另一个时，会在这里排成流程。";
    h.classList.remove("hidden");
  } else if (!nodes.some((n) => n.visible)) { h.textContent = "当前筛选条件下没有 skill。"; h.classList.remove("hidden"); }
  else h.classList.add("hidden");
}

// ------------------------------------------------------------------ search
const qEl = $("#q"), resEl = $("#results");
let resIdx = 0;
function norm(s) { return String(s || "").toLowerCase(); }
function setQuery(q) {
  state.query = q.trim(); qEl.value = q;
  state.matches = new Set();
  if (!state.query) { resEl.classList.remove("show"); return; }
  const terms = norm(state.query).split(/\s+/);
  const scored = [];
  for (const n of nodes) {
    if (!n.visible) continue;
    const hay = norm([n.id, n.s.title, n.s.what, n.s.description, (n.s.how || []).join(" "), n.cat?.name].join(" "));
    if (terms.every((t) => hay.includes(t))) {
      const sc = (norm(n.s.title).includes(terms[0]) ? 3 : 0) + (norm(n.id).includes(terms[0]) ? 2 : 0) + Math.log1p(n.uses);
      scored.push([sc, n]); state.matches.add(n);
    }
  }
  scored.sort((a, b) => b[0] - a[0]);
  resIdx = 0;
  resEl.innerHTML = scored.length ? scored.slice(0, 12).map(([, n], i) => `<div class="res${i === 0 ? " on" : ""}" data-id="${esc(n.id)}">
      <span class="dot" style="color:${n.color}"></span><div><div class="t">${esc(n.s.title)}</div><div class="id">${esc(n.id)}</div></div>
      <div class="s">${esc(n.cat?.name || "")}</div></div>`).join("") : `<div class="res"><span class="s" style="margin:0">没有匹配的 skill</span></div>`;
  resEl.classList.add("show");
  $$(".res[data-id]", resEl).forEach((el) => el.addEventListener("mousedown", (e) => { e.preventDefault(); pickResult(el.dataset.id); }));
}
function pickResult(id) { const n = byId.get(id); if (n) { select(n); resEl.classList.remove("show"); qEl.blur(); } }
qEl.addEventListener("input", () => setQuery(qEl.value));
qEl.addEventListener("focus", () => { if (state.query) resEl.classList.add("show"); });
qEl.addEventListener("blur", () => setTimeout(() => resEl.classList.remove("show"), 120));
qEl.addEventListener("keydown", (e) => {
  const items = $$(".res[data-id]", resEl);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault(); resIdx = clamp(resIdx + (e.key === "ArrowDown" ? 1 : -1), 0, items.length - 1);
    items.forEach((el, i) => el.classList.toggle("on", i === resIdx));
  } else if (e.key === "Enter" && items[resIdx]) pickResult(items[resIdx].dataset.id);
  else if (e.key === "Escape") { setQuery(""); qEl.blur(); }
});

// ------------------------------------------------------------------ filters
const filtersEl = $("#filters");
function chip(group, value, label, color, count) {
  const on = state[group].has(value);
  return `<span class="chip${on ? " on" : ""}" data-g="${group}" data-v="${esc(value)}">${color ? `<i style="color:${color}"></i>` : ""}${esc(label)}${count !== undefined ? ` <small>${count}</small>` : ""}</span>`;
}
function renderFilters() {
  const cnt = (fn) => DATA.skills.filter(fn).length;
  const agents = ["Claude", "Codex", "Gemini", "VS Code"].filter((a) => cnt((s) => s.agents.includes(a)));
  const layers = Object.keys(LAYER_NAMES).filter((l) => cnt((s) => s.layer === l));
  filtersEl.innerHTML = `
    <h4>哪个 AI 能用</h4><div class="chips">${agents.map((a) => chip("agents", a, a, AGENT_COLORS[a], cnt((s) => s.agents.includes(a)))).join("")}
      ${cnt((s) => !s.agents.length) ? chip("agents", "none", "都不能用", "#6f7894", cnt((s) => !s.agents.length)) : ""}</div>
    <h4>来源</h4><div class="chips">${layers.map((l) => chip("layers", l, LAYER_NAMES[l], null, cnt((s) => s.layer === l))).join("")}</div>
    <h4>关系线</h4><div class="chips">${Object.keys(REL_NAMES).map((r) => chip("rels", r, REL_NAMES[r], null, DATA.relations.filter((x) => x.type === r).length)).join("")}</div>
    <h4>其他</h4><div class="chips"><span class="chip${state.showHidden ? " on" : ""}" data-g="hidden">显示已隐藏的 skill <small>${cnt((s) => s.hidden)}</small></span></div>`;
  $$(".chip", filtersEl).forEach((el) => el.addEventListener("click", () => {
    if (el.dataset.g === "hidden") state.showHidden = !state.showHidden;
    else { const set = state[el.dataset.g]; set.has(el.dataset.v) ? set.delete(el.dataset.v) : set.add(el.dataset.v); }
    saveUI(); renderFilters(); applyFilters(false); if (state.selected && !state.selected.visible) select(null);
  }));
}
function updateFilterDot() {
  const def = state.layers.size === 5 && !state.layers.has("scheduled") && state.rels.size === 4 && ["Claude", "Codex", "Gemini"].every((a) => state.agents.has(a));
  $("#filterBtn").classList.toggle("active", !def);
}
function closeFilters() { filtersEl.classList.add("hidden"); }
$("#filterBtn").addEventListener("click", (e) => { e.stopPropagation(); renderFilters(); filtersEl.classList.toggle("hidden"); });
document.addEventListener("click", (e) => { if (!filtersEl.contains(e.target) && e.target !== $("#filterBtn")) closeFilters(); });

// ------------------------------------------------------------------ sidebar
function renderSide() {
  const vis = nodes.filter((n) => n.visible);
  $("#catList").innerHTML = (galaxyCats.length ? galaxyCats.map((g) => g.cat) : []).map((c) => {
    const ct = vis.filter((n) => n.cat === c).length;
    return `<div class="cat" data-cat="${esc(c.id)}" title="${esc(c.blurb || "")}"><span class="orb" style="color:${c.color}"></span><span class="nm">${esc(c.name)}</span><span class="ct">${ct}</span></div>`;
  }).join("") || `<div class="empty">没有可显示的分类</div>`;
  $$(".cat").forEach((el) => el.addEventListener("click", () => {
    if (state.view !== "galaxy") setView("galaxy");
    select(null);
    const C = galaxyCats.find((g) => g.cat.id === el.dataset.cat);
    if (C) zoomToRegion(C);
  }));
  const sleepy = vis.filter((n) => n.s.layer !== "system" && n.s.layer !== "archived" && (n.days === null || n.days >= 45))
    .sort((a, b) => (b.days ?? 1e6) - (a.days ?? 1e6));
  $("#sleepList").innerHTML = sleepy.length ? sleepy.slice(0, 14).map((n) => `<div class="sleep" data-id="${esc(n.id)}">
      <span class="orb" style="width:7px;height:7px;border-radius:50%;background:${n.color};opacity:.6"></span>
      <span class="nm">${esc(n.s.title)}</span><span class="d">${n.days === null ? "从未用过" : fmtDays(n.days) + "没用"}</span></div>`).join("")
    : `<div class="empty">所有 skill 最近 45 天内都用过</div>`;
  $$(".sleep").forEach((el) => el.addEventListener("click", () => select(byId.get(el.dataset.id))));
  $("#side").classList.toggle("collapsed", state.sideCollapsed);
}
$("#sideToggle").addEventListener("click", () => { state.sideCollapsed = !state.sideCollapsed; saveUI(); $("#side").classList.toggle("collapsed", state.sideCollapsed); });

function updateStats() {
  const vis = nodes.filter((n) => n.visible && n.s.layer !== "system");
  const wf = nodes.filter((n) => n.visible && n.role === "workflow").length;
  const sys = nodes.filter((n) => n.visible && n.s.layer === "system").length;
  $("#stats").textContent = `${vis.length} 个 skill${sys ? ` · ${sys} 个系统自带` : ""} · ${galaxyCats.length} 个星系 · ${wf} 个工作流 · 刷新于 ${fmtDate(DATA.generated_at)}`;
}

// ------------------------------------------------------------------ detail panel
const panel = $("#panel"), pbody = $("#panelBody");
function select(n) {
  state.selected = n; state.editing = false;
  document.body.classList.toggle("panel-open", !!n);
  if (!n) { panel.classList.add("closed"); return; }
  renderPanel(n);
  panel.classList.remove("closed");
  flyTo(n, 1.35);
}

function relRow(e, other, dir) {
  const note = e.note ? `<span class="note">${esc(e.note)}</span>` : "";
  const co = e.co_sessions ? ` · ${e.co_sessions} 次同场` : "";
  return `<div class="rel" data-id="${esc(other.id)}"><span class="dot" style="color:${other.color}"></span>
    <span class="nm">${esc(other.s.title)}${note}</span>
    <span class="basis ${esc(e.basis)}" title="依据">${esc(BASIS_NAMES[e.basis] || e.basis)}${co}</span>
    <button class="x" title="删除这条关系" data-from="${esc(e.from)}" data-to="${esc(e.to)}" data-type="${esc(e.type)}">×</button></div>`;
}

function pipelineOf(n) {
  if (n.role !== "workflow") return "";
  const seen = new Set([n]), order = [[n]];
  let frontier = [n];
  for (let d = 0; d < 6 && frontier.length; d++) {
    const nxt = [];
    for (const f of frontier) for (const e of f.out) if ((e.type === "calls" || e.type === "feeds") && !seen.has(e.b)) { seen.add(e.b); nxt.push(e.b); }
    if (nxt.length) order.push(nxt);
    frontier = nxt;
  }
  if (order.length < 2) return "";
  return `<div class="p-sec"><h5>流程</h5><div class="pipe">${order.map((col) => col.map((m) =>
    `<span class="node" data-id="${esc(m.id)}" style="color:${m.color};border-color:${hexA(m.color, 0.4)};background:${hexA(m.color, 0.08)}">${esc(m.s.title)}</span>`).join(" ")).join('<span class="arr">→</span>')}</div></div>`;
}

function renderPanel(n) {
  const s = n.s, u = s.usage || {}, c = n.color;
  const groups = [
    ["调用 →", n.out.filter((e) => e.type === "calls"), "b"],
    ["被调用 ←", n.inn.filter((e) => e.type === "calls"), "a"],
    ["产出交给 →", n.out.filter((e) => e.type === "feeds"), "b"],
    ["接收来自 ←", n.inn.filter((e) => e.type === "feeds"), "a"],
    ["功能相近", [...n.out, ...n.inn].filter((e) => e.type === "overlaps"), null],
    ["文件里提到", [...n.out, ...n.inn].filter((e) => e.type === "mentions"), null],
  ];
  const relHtml = groups.filter((g) => g[1].length).map(([lbl, list, side]) => `<div class="rel-group"><div class="lbl">${lbl}</div>${
    list.map((e) => relRow(e, side ? e[side] : (e.a === n ? e.b : e.a))).join("")}</div>`).join("");
  const agents = s.agents.length ? s.agents.map((a) => `<span class="tag agent"><i style="background:${AGENT_COLORS[a] || "#ccc"}"></i>${esc(a)}</span>`).join("")
    : `<span class="tag warn">当前没有 AI 能用</span>`;
  const byAgent = Object.entries(u.by_agent || {}).map(([a, v]) => `${a} ${v.sessions} 次`).join(" · ");
  const where = s.project ? `项目 <code>${esc(s.project)}</code>` : s.plugin ? `插件 <code>${esc(s.plugin)}</code>` : LAYER_NAMES[s.layer];
  pbody.innerHTML = `
    <button class="p-close" title="关闭 (Esc)">✕</button>
    <div class="p-head" style="--c:${c}">
      <div class="p-star${n.role === "workflow" ? " wf" : ""}"></div>
      <div><div class="p-title">${esc(s.title)}</div><div class="p-id">${esc(s.id)}</div></div>
    </div>
    <div class="tags" style="--c:${c}">
      <span class="tag c">${esc(n.cat ? n.cat.name : "未分类")}</span>
      <span class="tag">${esc(ROLE_NAMES[n.role] || n.role)}</span>
      ${agents}
      ${s.layer !== "personal" ? `<span class="tag">${esc(LAYER_NAMES[s.layer])}</span>` : ""}
      ${!s.analyzed ? `<span class="tag warn">待 AI 分析</span>` : s.stale ? `<span class="tag warn">内容已变，待重新分析</span>` : ""}
      ${s.copies_differ ? `<span class="tag warn">多处副本内容不一致</span>` : ""}
      ${s.manual.length ? `<span class="tag" style="color:#ff9fd5">有手动修正</span>` : ""}
    </div>
    <div class="p-sec"><h5>干什么</h5><div class="p-what">${esc(s.what)}</div></div>
    ${s.how && s.how.length ? `<div class="p-sec" style="--c:${c}"><h5>怎么干</h5><ol class="steps">${s.how.map((h) => `<li>${esc(h)}</li>`).join("")}</ol></div>` : ""}
    ${pipelineOf(n)}
    <div class="p-sec"><h5>使用情况</h5>
      <div class="stats">
        <div class="stat ${n.days !== null && n.days > 60 ? "sleepy" : ""}"><b>${n.days === null ? "—" : fmtDays(n.days)}</b><span>${n.days === null ? "从未使用" : "距上次使用"}</span></div>
        <div class="stat"><b>${u.sessions || 0}</b><span>用过的会话</span></div>
        <div class="stat"><b class="date">${fmtDate(u.last_used)}</b><span>上次使用日期</span></div>
      </div>
      <div class="where" style="margin-top:8px">${byAgent ? byAgent + " · " : ""}统计截至刷新日 ${fmtDate(DATA.generated_at)}${u.last_maintained ? ` · 上次修改 skill ${fmtDate(u.last_maintained)}` : ""}</div>
      ${u.recent_titles && u.recent_titles.length ? `<ul class="used-in">${u.recent_titles.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : ""}
    </div>
    <div class="p-sec ${state.editing ? "editing" : ""}" id="relSec"><h5>关系</h5>${relHtml || `<div class="empty" style="padding:0">没有发现和其他 skill 的关系</div>`}</div>
    <div class="p-sec"><h5>来源</h5><div class="where">${where}</div></div>
    ${editBox(n)}`;
  $(".p-close", pbody).addEventListener("click", () => select(null));
  $$(".rel", pbody).forEach((el) => el.addEventListener("click", (e) => { if (!e.target.classList.contains("x")) select(byId.get(el.dataset.id)); }));
  $$(".pipe .node", pbody).forEach((el) => el.addEventListener("click", () => select(byId.get(el.dataset.id))));
  $$(".rel .x", pbody).forEach((el) => el.addEventListener("click", (e) => {
    e.stopPropagation(); send({ op: "remove_relation", from: el.dataset.from, to: el.dataset.to, type: el.dataset.type }, "已删除这条关系");
  }));
  bindEdit(n);
}

// ------------------------------------------------------------------ corrections
function editBox(n) {
  if (!LIVE) return `<details class="edit-box"><summary>修正</summary><div class="note-ro">这是离线快照，不能直接保存修改。让 AI 运行 <code>atlas.py serve --detach --open</code> 后在打开的页面里修正，或者直接告诉 AI 要怎么改（例如“把 A 归到 B 类”“A 不调用 B”）。</div></details>`;
  const s = n.s;
  const catOpts = DATA.all_categories.map((c) => `<option value="${esc(c.id)}"${c.id === s.category ? " selected" : ""}>${esc(c.name)}</option>`).join("");
  const others = nodes.filter((m) => m !== n).sort((a, b) => a.s.title.localeCompare(b.s.title, "zh"))
    .map((m) => `<option value="${esc(m.id)}">${esc(m.s.title)} · ${esc(m.id)}</option>`).join("");
  return `<details class="edit-box" ${state.editing ? "open" : ""}><summary>修正（保存后下次刷新也会保留）</summary>
    <div class="field"><label>显示名称</label><input id="e-title" value="${esc(s.title)}"></div>
    <div class="row">
      <div class="field"><label>分类</label><select id="e-cat">${catOpts}<option value="__new">＋ 新建分类…</option></select></div>
      <div class="field"><label>角色</label><select id="e-role">
        <option value="">自动判断</option>${Object.entries(ROLE_NAMES).map(([k, v]) => `<option value="${k}"${s.role === k && s.manual.includes("role") ? " selected" : ""}>${v}</option>`).join("")}</select></div>
    </div>
    <div class="field"><label>干什么</label><textarea id="e-what">${esc(s.what)}</textarea></div>
    <div class="field"><label>怎么干（一行一步）</label><textarea id="e-how" rows="4">${esc((s.how || []).join("\n"))}</textarea></div>
    <div class="row" style="margin-bottom:14px">
      <button class="btn" id="e-save">保存</button>
      <button class="btn ghost" id="e-hide">${s.hidden ? "取消隐藏" : "隐藏这颗星"}</button>
      ${s.manual.length ? `<button class="btn ghost" id="e-reset">恢复 AI 结果</button>` : ""}
    </div>
    <div class="field"><label>添加关系</label>
      <div class="row"><select id="r-dir"><option value="out">这个 →</option><option value="in">← 这个</option></select>
      <select id="r-type">${Object.entries(REL_NAMES).filter(([k]) => k !== "mentions").map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select></div>
      <select id="r-to" style="margin-top:6px">${others}</select>
      <input id="r-note" placeholder="备注（可选）" style="margin-top:6px">
      <div class="row" style="margin-top:6px"><button class="btn pink" id="r-add">添加</button></div>
      <div class="note-ro" style="margin-top:8px">展开这里时，上面每条关系右侧会出现 ×，点它删除。</div>
    </div></details>`;
}
function bindEdit(n) {
  if (!LIVE) return;
  const box = $(".edit-box", pbody);
  box.addEventListener("toggle", () => { state.editing = box.open; $("#relSec").classList.toggle("editing", box.open); });
  $("#e-cat").addEventListener("change", async (e) => {
    if (e.target.value !== "__new") return;
    const name = prompt("新分类的名字："); if (!name) { e.target.value = n.s.category; return; }
    const id = "c-" + hash(name).toString(36);
    await send({ op: "add_category", id, name }, null);
    await send({ op: "set_skill", id: n.id, fields: { category: id } }, `已归到「${name}」`);
  });
  $("#e-save").addEventListener("click", () => {
    const how = $("#e-how").value.split("\n").map((x) => x.trim()).filter(Boolean);
    const f = { title: $("#e-title").value.trim(), category: $("#e-cat").value, role: $("#e-role").value || null,
      what: $("#e-what").value.trim(), how };
    // only store what actually changed, so later AI updates still flow into untouched fields
    const s = n.s, out = {};
    if (f.title !== s.title) out.title = f.title;
    if (f.category !== s.category && f.category !== "__new") out.category = f.category;
    if (f.role !== (s.manual.includes("role") ? s.role : null)) out.role = f.role;
    if (f.what !== s.what) out.what = f.what;
    if (JSON.stringify(how) !== JSON.stringify(s.how || [])) out.how = how;
    if (!Object.keys(out).length) return toast("没有改动");
    send({ op: "set_skill", id: n.id, fields: out }, "已保存修正");
  });
  $("#e-hide").addEventListener("click", () => send({ op: "set_skill", id: n.id, fields: { hidden: !n.s.hidden || null } }, n.s.hidden ? "已取消隐藏" : "已隐藏，可在筛选里显示"));
  const reset = $("#e-reset"); if (reset) reset.addEventListener("click", () => send({ op: "reset_skill", id: n.id }, "已恢复 AI 结果"));
  $("#r-add").addEventListener("click", () => {
    const other = $("#r-to").value, out = $("#r-dir").value === "out";
    send({ op: "add_relation", from: out ? n.id : other, to: out ? other : n.id, type: $("#r-type").value, note: $("#r-note").value.trim() }, "已添加关系");
  });
}
async function send(op, msg) {
  try {
    const res = await fetch("/api/override", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(op) });
    if (!res.ok) throw new Error(await res.text());
    DATA = await res.json();
    const sel = state.selected && state.selected.id, editing = state.editing;
    buildModel(true);
    if (sel && byId.has(sel)) { state.selected = byId.get(sel); state.editing = editing; renderPanel(state.selected); flyTo(state.selected, cam.tk); }
    if (msg) toast(msg);
  } catch (err) { toast("保存失败：" + err.message); }
}
function toast(msg) {
  const t = document.createElement("div"); t.className = "toast"; t.textContent = msg; document.body.appendChild(t);
  setTimeout(() => { t.style.opacity = "0"; setTimeout(() => t.remove(), 300); }, 1800);
}

// ------------------------------------------------------------------ boot
resize();
buildModel(false);
$$("#views button").forEach((b) => b.classList.toggle("on", b.dataset.view === state.view));
for (const v in viewW) viewW[v] = v === state.view ? 1 : 0;
fit(); cam.x = cam.tx; cam.y = cam.ty; cam.k = cam.tk * 0.6;
setHint();
requestAnimationFrame(frame);
window.__atlas = { state, nodes: () => nodes, edges: () => edges, select: (id) => select(byId.get(id)), setView,
  // read-only screen geometry, used by automated checks
  geometry: () => ({ k: cam.k, regions: galaxyCats.map((C) => { const [x, y] = toScreen(C.x, C.y); return { id: C.cat.id, x, y, r: C.R * cam.k }; }),
    stars: nodes.filter((n) => n.visible).map((n) => { const [x, y] = toScreen(n.x, n.y); return { id: n.id, cat: n.cat && n.cat.id, x, y }; }) }) };
})();
