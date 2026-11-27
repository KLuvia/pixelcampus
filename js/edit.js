/**
 * 地图编辑器（开发者模式）
 *
 * - 建筑：改名称 / 类型 / 层数 / 隐藏，或在画布上重画轮廓（拆分合并的大楼）
 * - 水系 / 绿地：重画轮廓、隐藏
 * - 道路：改类型（广场 / 主干 / 支路 / 小径）与宽度
 * - 场景物：摆放 / 改类型 / 删除自行车、长椅及各类可交互物件
 * - 树：摆放 / 隐藏 / 换品种
 *
 * 两套存档按地图变体分开，重新生成地图时不丢：
 *   地图 → overrides[变体].json
 *   场景物 → scene[变体].json（启动时不现场生成，直接读这份）
 */
import { BUILDINGS, SPOTS, MAP, PPM, MAP_VARIANT } from './world.js';
import { sceneDoc, nextEid, nextBikeId, saveSceneDoc, sceneFile } from './scene.js';
import { NPC_TYPES, makeDocNpc, removeRuntimeNpc } from './npcs.js';

const SUFFIX = MAP_VARIANT === 'std' ? '' : '-' + MAP_VARIANT;
const KEY = 'thu:overrides' + (MAP_VARIANT === 'std' ? '' : ':' + MAP_VARIANT);
const OVR_FILE = '/data/overrides' + SUFFIX + '.json';
const OVR_API = '/api/overrides' + (MAP_VARIANT === 'std' ? '' : '?variant=' + MAP_VARIANT);
const KINDS = [
  ['teach', '教学'], ['lab', '实验'], ['office', '办公'], ['dorm', '宿舍'],
  ['canteen', '食堂'], ['library', '图书馆'], ['gym', '体育'], ['hall', '礼堂'],
  ['hospital', '医院'], ['shop', '商业'], ['gate', '门'],
];
const ROAD_KINDS = [['plaza', '广场/大铺装'], ['main', '主干道'], ['road', '支路'], ['path', '小径']];
const LAYERS = [
  ['building', '建筑'], ['road', '道路'], ['water', '水系'], ['lawn', '绿地'],
  ['prop', '场景物'], ['tree', '树'], ['npc', 'NPC'],
];
const PROP_KINDS = [
  ['bike', '自行车'], ['bench', '长椅'], ['bin', '垃圾桶'], ['board', '公告栏'],
  ['vending', '售货机'], ['locker', '快递柜'], ['fountain', '喷泉'], ['postbox', '邮筒'],
  ['hydrant', '消防栓'], ['cone', '路障锥'], ['cat', '校园猫'], ['busstop', '站牌'],
  ['banner', '横幅'], ['flowers', '花丛'], ['bush', '灌木'], ['lamp', '路灯'],
];
const TREE_KINDS = [['round', '圆冠阔叶'], ['autumn', '秋色'], ['conifer', '针叶塔形'], ['poplar', '杨树']];
const PROP_SIZE = {
  bike: [13, 4.5], bench: [15, 5], bin: [5, 4], board: [13, 3], vending: [7, 4],
  shuttle: [5, 3], postbox: [5, 4], fountain: [5, 4], locker: [13, 4], cat: [5, 4],
  cone: [4, 4], hydrant: [4, 4], busstop: [4, 4], banner: [10, 3],
  flowers: [3, 3], bush: [5, 5], lamp: [3, 3],
};
const INTERACTIVE = new Set([
  'bike', 'bench', 'bin', 'board', 'vending', 'shuttle', 'postbox', 'fountain',
  'locker', 'cat', 'cone', 'hydrant', 'busstop', 'banner',
]);

let OV = { buildings: {}, roads: {}, areas: { water: {}, lawns: {}, grounds: {} }, spots: {} };
let dirty = false;
let sceneDirty = false;
let enabled = false;
let mode = false;
let layer = 'building';
let sel = null;
let hover = null;
let drawing = null;
let placing = null;     // { layer, kind }：点地图即摆放，Esc 退出
let drag = null;        // 拖动状态：{ start, snapshot, sel, moved, lastAt }
let fieldsNpcEid = null;
let ctxRef = null;

/* ---------------- 几何 ---------------- */

function polyArea(r) {
  let s = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    s += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]);
  }
  return Math.abs(s / 2);
}
function polyCentroid(r) {
  let x = 0, y = 0, a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const f = r[j][0] * r[i][1] - r[i][0] * r[j][1];
    a += f; x += (r[j][0] + r[i][0]) * f; y += (r[j][1] + r[i][1]) * f;
  }
  a *= 0.5;
  if (Math.abs(a) < 1e-6) {
    const n = r.length;
    return [r.reduce((s, p) => s + p[0], 0) / n, r.reduce((s, p) => s + p[1], 0) / n];
  }
  return [x / (6 * a), y / (6 * a)];
}
function pointInPoly(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function distToSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const L = dx * dx + dy * dy || 1;
  let t = ((px - ax) * dx + (py - ay) * dy) / L;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}
function distToLine(x, y, pts) {
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const d = distToSeg(x, y, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
    if (d < best) best = d;
  }
  return best;
}

/* ---------------- 读写 ---------------- */

export async function loadOverrides() {
  let file = null;
  try {
    const r = await fetch(OVR_FILE, { cache: 'no-store' });
    if (r.ok) file = await r.json();
  } catch { /* 没有就用空 */ }
  let local = null;
  try { local = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { local = null; }
  // 文件优先：Inkscape 导回 / 手改 overrides.json 后刷新即生效。
  // localStorage 只存「游戏内编辑器改了但还没点保存」的草稿（仅离线兜底 + dirty 提示）。
  OV = file || local || {};
  OV.buildings = OV.buildings || {};
  OV.roads = OV.roads || {};
  OV.spots = OV.spots || {};
  OV.areas = OV.areas || {};
  for (const k of ['water', 'lawns', 'grounds']) OV.areas[k] = OV.areas[k] || {};
  dirty = !!local;
  applyOverrides();
  return OV;
}

function matchById(list, id, cx, cy, keyOf) {
  const hit = list.find((q) => keyOf(q) === id);
  if (hit) return hit;
  if (cx === undefined) return null;
  let best = null, bd = 10;
  for (const q of list) {
    const c = q.ring ? [q.cx, q.cy] : polyCentroid(q.pts);
    const d = Math.hypot(c[0] - cx, c[1] - cy);
    if (d < bd) { bd = d; best = q; }
  }
  return best;
}

function reshapeBuilding(b, poly) {
  b.ring = poly;
  b.area = polyArea(poly);
  const c = polyCentroid(poly);
  b.cx = +c[0].toFixed(1);
  b.cy = +c[1].toFixed(1);
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
  b.x = Math.min(...xs); b.y = Math.min(...ys);
  b.w = Math.max(...xs) - b.x; b.h = Math.max(...ys) - b.y;
}

/** 把外部数据（如 SVG 导入器）套进当前覆盖层 */
export function applyData(data) {
  OV = data || {};
  OV.buildings = OV.buildings || {};
  OV.roads = OV.roads || {};
  OV.spots = OV.spots || {};
  OV.areas = OV.areas || {};
  for (const k of ['water', 'lawns', 'grounds']) OV.areas[k] = OV.areas[k] || {};
  applyOverrides();
}

/** 新增对象：overrides 里的 buildingsAdd / areasAdd / roadsAdd */
const addedOnce = new WeakSet();
function applyAdditions() {
  for (const o of OV.buildingsAdd || []) {
    if (!o.poly || o.done) continue;
    const poly = o.poly;
    const c = polyCentroid(poly);
    const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
    const b = {
      id: o.id || ('new' + (BUILDINGS.length + 1)),
      name: o.name || '',
      kind: o.kind || 'teach',
      levels: o.levels || 2,
      area: polyArea(poly),
      x: Math.min(...xs), y: Math.min(...ys),
      w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys),
      cx: +c[0].toFixed(1), cy: +c[1].toFixed(1),
      ring: poly,
      cls: o.cls || 'academic',
    };
    BUILDINGS.push(b);
    addedOnce.add(o);
  }
  for (const key of ['water', 'lawns', 'grounds']) {
    for (const o of (OV.areasAdd && OV.areasAdd[key]) || []) {
      if (!o.poly || o.done) continue;
      MAP[key].push({ pts: o.poly, hidden: !!o.hidden });
      addedOnce.add(o);
    }
  }
  for (const o of OV.roadsAdd || []) {
    if (!o.pts || o.done) continue;
    MAP.roads.push({ kind: o.kind || 'road', w: o.w || 6, pts: o.pts });
    addedOnce.add(o);
  }
}

export function applyOverrides() {
  applyAdditions();
  for (const [id, o] of Object.entries(OV.buildings)) {
    const b = matchById(BUILDINGS, id, o.cx, o.cy, (q) => q.id);
    if (!b) continue;
    if (o.name !== undefined) b.name = o.name;
    if (o.kind !== undefined) b.kind = o.kind;
    if (o.levels !== undefined) b.levels = o.levels;
    if (o.hidden !== undefined) b.hidden = !!o.hidden;
    if (o.poly) reshapeBuilding(b, o.poly);
  }
  for (const [i, o] of Object.entries(OV.roads)) {
    const r = MAP.roads[+i];
    if (!r) continue;
    if (o.kind !== undefined) r.kind = o.kind;
    if (o.w !== undefined) r.w = o.w;
    if (o.hidden !== undefined) r.hidden = !!o.hidden;
    if (o.pts) r.pts = o.pts;          // Inkscape 导回的道路走向（import-svg 存 pts）
  }
  for (const key of ['water', 'lawns', 'grounds']) {
    const list = MAP[key] || [];
    for (const [i, o] of Object.entries(OV.areas[key])) {
      const it = list[+i];
      if (!it) continue;
      if (o.poly) it.pts = o.poly;
      if (o.hidden !== undefined) it.hidden = !!o.hidden;
    }
  }
  for (const [id, o] of Object.entries(OV.spots)) {
    const s = SPOTS.find((q) => q.id === id);
    if (!s) continue;
    if (o.name !== undefined) s.name = o.name;
    if (o.x !== undefined) s.x = o.x;
    if (o.y !== undefined) s.y = o.y;
  }
}

/* ---------------- 场景文档：树 / 场景物 ---------------- */

function docList(l) {
  const d = sceneDoc() || {};
  return l === 'prop' ? d.props : l === 'npc' ? d.npcs : d.trees;
}
function docEntry(s) {
  if (!s || !sceneDoc()) return null;
  return (docList(s.layer) || []).find((q) => q.eid === s.ref.eid) || null;
}
/** 世界里的对象是文档的副本；改完文档重建后要按 eid 找回选中项 */
function resyncSel() {
  if (!sel || (sel.layer !== 'prop' && sel.layer !== 'tree' && sel.layer !== 'npc')) return;
  const list = sel.layer === 'prop' ? ctxRef.world.props : sel.layer === 'npc' ? ctxRef.npcs : ctxRef.world.trees;
  const found = list.find((q) => q.eid === sel.ref.eid);
  if (found) sel.ref = found;
  else sel = null;
}
/** 改类型时同步碰撞尺寸、可交互标记、自行车编号 */
function shapeProp(p, kind) {
  const s = PROP_SIZE[kind] || [5, 4];
  p.kind = kind;
  p.hl = s[0]; p.hw = s[1];
  p.use = INTERACTIVE.has(kind);
  if (kind === 'bike') {
    p.id = p.id || ('bk' + nextBikeId());
    p.home = p.home || { x: p.x, y: p.y, ang: p.ang || 0 };
    if (p.color === undefined) p.color = 0;
  } else {
    delete p.id; delete p.home; delete p.color;
  }
  if (kind === 'flowers' && !p.n) p.n = 5;
  if (kind !== 'flowers') delete p.n;
  if (kind === 'banner' && !p.text) p.text = '欢迎来到清华园';
  if (kind !== 'banner') delete p.text;
}
function makeProp(kind, x, y) {
  const p = { eid: nextEid('p'), kind, x: +x.toFixed(2), y: +y.toFixed(2), ang: 0, seed: Math.random() };
  shapeProp(p, kind);
  if (p.home) p.home = { x: p.x, y: p.y, ang: 0 };
  if (p.color !== undefined) p.color = Math.floor(Math.random() * 6);
  return p;
}
function makeTree(kind, x, y) {
  return { eid: nextEid('t'), kind, x: +x.toFixed(2), y: +y.toFixed(2), s: 1.25, seed: Math.random() };
}
function makeNpc(kind, x, y) {
  return {
    eid: nextEid('n'), kind, x: +x.toFixed(2), y: +y.toFixed(2),
    dir: 'down', name: '', say: '', fixed: true,
  };
}
/** 场景文档变化后：重建世界 → 找回选中项 → 重画 */
function refreshScene() {
  sceneDirty = true;
  ctxRef.refresh(sceneDoc());
  resyncSel();
  refreshPanel();
}

function persist() {
  dirty = true;
  try { localStorage.setItem(KEY, JSON.stringify(OV)); } catch {}
}

export async function saveOverrides() {
  let ok = false, info = null;
  try {
    const r = await fetch(OVR_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(OV),
    });
    ok = r.ok;
    if (ok) { try { info = await r.json(); } catch { info = null; } }
  } catch { ok = false; }
  if (!ok) {
    downloadJson();
    throw new Error('已下载 overrides.json，放到 public/data/ 后重启服务即可');
  }
  localStorage.removeItem(KEY);
  dirty = false;
  refreshPanel();
  return info || {};      // { file: 'overrides-xml.json', bytes }
}

function downloadJson() {
  const blob = new Blob([JSON.stringify(OV, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'overrides.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ---------------- 命中检测 ---------------- */

function pickBuilding(mx, my) {
  const cands = BUILDINGS.filter((b) => !b.hidden && pointInPoly(mx, my, b.ring));
  if (!cands.length) return null;
  cands.sort((a, b) => a.area - b.area);
  return cands[0];
}
function pickArea(mx, my, key) {
  const list = MAP[key] || [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (it.hidden) continue;
    if (pointInPoly(mx, my, it.pts)) return { i, it };
  }
  return null;
}
function pickRoad(mx, my) {
  let best = null, bd = Infinity;
  for (let i = 0; i < MAP.roads.length; i++) {
    const r = MAP.roads[i];
    if (r.hidden) continue;
    const d = distToLine(mx, my, r.pts);
    const lim = Math.max(r.w / 2, 2.5);
    if (d <= lim && d < bd) { bd = d; best = { i, r }; }
  }
  return best;
}

/** 在 64px 桶的九宫格里找最近的对象（米坐标） */
function pickBucket(mx, my, buckets, limit) {
  const world = ctxRef && ctxRef.world;
  if (!world || !world[buckets]) return null;
  let best = null, bd = limit;
  const bx = Math.floor(mx * PPM / 64), by = Math.floor(my * PPM / 64);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const list = world[buckets].get((bx + dx) + ',' + (by + dy));
      if (!list) continue;
      for (const q of list) {
        if (q.hidden || q.taken || q.removed) continue;
        const d = Math.hypot(q.x - mx, q.y - my);
        if (d < bd) { bd = d; best = q; }
      }
    }
  }
  return best;
}

function pickNpc(mx, my) {
  const list = ctxRef && ctxRef.npcs;
  if (!list) return null;
  let best = null, bd = 12;
  for (const n of list) {
    const d = Math.hypot(n.x / PPM - mx, n.y / PPM - my);
    if (d < bd) { bd = d; best = n; }
  }
  return best;
}

function pick(mx, my) {
  if (layer === 'building') {
    const b = pickBuilding(mx, my);
    return b ? { layer, ref: b, id: b.id, label: b.name || '无名建筑' } : null;
  }
  if (layer === 'road') {
    const r = pickRoad(mx, my);
    return r ? { layer, ref: r.r, id: String(r.i), label: `${r.r.kind} ${r.r.w}m` } : null;
  }
  if (layer === 'prop') {
    const p = pickBucket(mx, my, 'propBuckets', 7);
    if (!p) return null;
    const name = (PROP_KINDS.find((k) => k[0] === p.kind) || [p.kind, p.kind])[1];
    return { layer, ref: p, id: p.eid, label: `${name}${p.id ? ' ' + p.id : ''}` };
  }
  if (layer === 'tree') {
    const t = pickBucket(mx, my, 'treeBuckets', 9);
    if (!t) return null;
    const name = (TREE_KINDS.find((k) => k[0] === t.kind) || [t.kind, t.kind])[1];
    return { layer, ref: t, id: t.eid, label: name };
  }
  if (layer === 'npc') {
    const n = pickNpc(mx, my);
    if (!n) return null;
    const name = (NPC_TYPES.find((k) => k[0] === n.kind) || [n.kind, n.kind])[1];
    return { layer, ref: n, id: n.eid, label: n.name || name };
  }
  const key = layer === 'water' ? 'water' : 'lawns';
  const a = pickArea(mx, my, key);
  return a ? { layer, ref: a.it, id: String(a.i), label: `${layer} #${a.i}` } : null;
}

/* ---------------- 界面 ---------------- */

let panel, btn, nameEl, kindEl, lvEl, hideEl, widthEl, roadKindEl;
let propTypeEl, treeTypeEl, treeSizeEl, npcTypeEl, npcNameEl, npcSayEl;
let infoEl, statusEl, drawBtn, delBtn, placeBtn;
let rowName, rowKind, rowLv, rowHide, rowWidth, rowRoadKind, rowPropType, rowTreeType, rowTreeSize;
let rowNpcKind, rowNpcName, rowNpcSay;

function buildUI() {
  btn = document.getElementById('btn-edit');
  if (!btn) {
    btn = document.createElement('button');
    btn.id = 'btn-edit';
    btn.className = 'pill';
    btn.textContent = '编辑';
    btn.hidden = true;
    document.body.appendChild(btn);
  }

  panel = document.createElement('div');
  panel.id = 'edit-panel';
  panel.hidden = true;
  panel.innerHTML = `
    <header><b>地图编辑</b><button class="x">×</button></header>
    <div class="tabs" id="ed-tabs"></div>
    <p class="tip">左键点选，按住拖动可改位置；场景物 / 树 / NPC 选好类型点「摆放」再点地图</p>
    <div class="row" id="row-name"><label>名称</label><input id="ed-name" maxlength="24" /></div>
    <div class="row" id="row-kind"><label>类型</label><select id="ed-kind"></select></div>
    <div class="row" id="row-lv"><label>层数</label><input id="ed-lv" type="number" min="1" max="20" /></div>
    <div class="row" id="row-roadkind"><label>类型</label><select id="ed-roadkind"></select></div>
    <div class="row" id="row-width"><label>宽度</label><input id="ed-width" type="number" min="1" max="40" step="0.5" /></div>
    <div class="row" id="row-proptype"><label>物件</label><select id="ed-proptype"></select></div>
    <div class="row" id="row-treetype"><label>树种</label><select id="ed-treetype"></select></div>
    <div class="row" id="row-treesize"><label>大小</label><input id="ed-treesize" type="number" min="0.7" max="2.2" step="0.05" /></div>
    <div class="row" id="row-npckind"><label>NPC</label><select id="ed-npckind"></select></div>
    <div class="row" id="row-npcname"><label>名字</label><input id="ed-npcname" maxlength="16" placeholder="留空用默认称呼" /></div>
    <div class="row row-tall" id="row-npcsay"><label>台词</label><textarea id="ed-npcsay" rows="2" placeholder="留空用默认对话；用 ; 分句"></textarea></div>
    <div class="row" id="row-hide"><label>隐藏</label><input id="ed-hide" type="checkbox" /></div>
    <p id="ed-info" class="info"></p>
    <div class="acts"><button id="ed-place">摆放</button><button id="ed-draw">重画轮廓</button><button id="ed-del">隐藏</button></div>
    <div class="acts"><button id="ed-save" class="primary">保存到服务器</button></div>
    <p id="ed-status" class="status"></p>`;
  document.body.appendChild(panel);

  nameEl = panel.querySelector('#ed-name');
  kindEl = panel.querySelector('#ed-kind');
  lvEl = panel.querySelector('#ed-lv');
  hideEl = panel.querySelector('#ed-hide');
  widthEl = panel.querySelector('#ed-width');
  roadKindEl = panel.querySelector('#ed-roadkind');
  propTypeEl = panel.querySelector('#ed-proptype');
  treeTypeEl = panel.querySelector('#ed-treetype');
  treeSizeEl = panel.querySelector('#ed-treesize');
  npcTypeEl = panel.querySelector('#ed-npckind');
  npcNameEl = panel.querySelector('#ed-npcname');
  npcSayEl = panel.querySelector('#ed-npcsay');
  infoEl = panel.querySelector('#ed-info');
  statusEl = panel.querySelector('#ed-status');
  drawBtn = panel.querySelector('#ed-draw');
  delBtn = panel.querySelector('#ed-del');
  placeBtn = panel.querySelector('#ed-place');
  rowName = panel.querySelector('#row-name');
  rowKind = panel.querySelector('#row-kind');
  rowLv = panel.querySelector('#row-lv');
  rowHide = panel.querySelector('#row-hide');
  rowWidth = panel.querySelector('#row-width');
  rowRoadKind = panel.querySelector('#row-roadkind');
  rowPropType = panel.querySelector('#row-proptype');
  rowTreeType = panel.querySelector('#row-treetype');
  rowTreeSize = panel.querySelector('#row-treesize');
  rowNpcKind = panel.querySelector('#row-npckind');
  rowNpcName = panel.querySelector('#row-npcname');
  rowNpcSay = panel.querySelector('#row-npcsay');

  const options = (el, pairs) => {
    for (const [v, t] of pairs) {
      const o = document.createElement('option'); o.value = v; o.textContent = t; el.appendChild(o);
    }
  };
  options(kindEl, KINDS.map(([v, t]) => [v, `${t}（${v}）`]));
  options(roadKindEl, ROAD_KINDS);
  options(propTypeEl, PROP_KINDS);
  options(treeTypeEl, TREE_KINDS);
  options(npcTypeEl, NPC_TYPES);

  const tabs = panel.querySelector('#ed-tabs');
  for (const [id, label] of LAYERS) {
    const b = document.createElement('button');
    b.dataset.layer = id;
    b.textContent = label;
    b.addEventListener('click', () => { layer = id; sel = null; drawing = null; placing = null; drag = null; refreshPanel(); });
    tabs.appendChild(b);
  }

  btn.addEventListener('click', () => toggle());
  panel.querySelector('.x').addEventListener('click', () => toggle(false));
  drawBtn.addEventListener('click', () => startDraw());
  placeBtn.addEventListener('click', () => {
    if (placing && placing.layer === layer) { placing = null; refreshPanel(); return; }
    const kind = layer === 'tree' ? treeTypeEl.value : layer === 'npc' ? npcTypeEl.value : propTypeEl.value;
    placing = { layer, kind };
    drawing = null;
    sel = null;
    refreshPanel();
  });
  delBtn.addEventListener('click', () => {
    if (!sel) return;
    if (sel.layer === 'prop' || sel.layer === 'tree' || sel.layer === 'npc') removeSelection();
    else setField({ hidden: true });
  });
  panel.querySelector('#ed-save').addEventListener('click', async () => {
    statusEl.textContent = '保存中…';
    const expectMap = 'overrides' + (MAP_VARIANT === 'std' ? '' : '-' + MAP_VARIANT) + '.json';
    const expectScene = sceneFile();
    const [a, b] = await Promise.allSettled([saveOverrides(), saveSceneDoc()]);
    const msgs = [];
    if (a.status === 'fulfilled') {
      const f = a.value.file || expectMap;
      msgs.push(f === expectMap ? f : `⚠ 地图写入 ${f}（应为 ${expectMap}）：服务端未重启`);
    } else msgs.push('地图保存失败（已下载文件，请手动放到 public/data/）');
    if (b.status === 'fulfilled') {
      const f = b.value.file || expectScene;
      msgs.push(f === expectScene ? f : `⚠ 场景写入 ${f}（应为 ${expectScene}）：服务端未重启`);
      sceneDirty = false;
    } else msgs.push('场景保存失败：' + b.reason.message);
    // 指纹纳入 NPC 后要让在线玩家立刻收到对齐提示
    if (ctxRef.syncHash) ctxRef.syncHash();
    refreshPanel();
    statusEl.textContent = msgs.join(' + ');
  });

  nameEl.addEventListener('change', () => sel && sel.layer === 'building' && setField({ name: nameEl.value.trim() }));
  kindEl.addEventListener('change', () => sel && sel.layer === 'building' && setField({ kind: kindEl.value }));
  lvEl.addEventListener('change', () => sel && sel.layer === 'building' && setField({ levels: +lvEl.value || 3 }));
  widthEl.addEventListener('change', () => sel && sel.layer === 'road' && setField({ w: Math.max(1, +widthEl.value || 6) }));
  roadKindEl.addEventListener('change', () => sel && sel.layer === 'road' && setField({ kind: roadKindEl.value }));
  propTypeEl.addEventListener('change', () => { if (sel && sel.layer === 'prop') setField({ kind: propTypeEl.value }); });
  treeTypeEl.addEventListener('change', () => { if (sel && sel.layer === 'tree') setField({ kind: treeTypeEl.value }); });
  treeSizeEl.addEventListener('change', () => {
    if (sel && sel.layer === 'tree') setField({ s: Math.min(2.2, Math.max(0.7, +treeSizeEl.value || 1.25)) });
  });
  npcNameEl.addEventListener('change', () => { if (sel && sel.layer === 'npc') setField({ name: npcNameEl.value.trim() }); });
  npcSayEl.addEventListener('change', () => { if (sel && sel.layer === 'npc') setField({ say: npcSayEl.value.trim() }); });
  hideEl.addEventListener('change', () => sel && setField({ hidden: hideEl.checked }));
}

function setField(patch) {
  if (!sel) return;
  if (sel.layer === 'prop' || sel.layer === 'tree') {
    const e = docEntry(sel);
    if (!e) return;
    Object.assign(e, patch);
    if (sel.layer === 'prop' && patch.kind !== undefined) shapeProp(e, patch.kind);
    refreshScene();
    return;
  }
  if (sel.layer === 'npc') {
    const e = docEntry(sel);
    if (!e) return;
    Object.assign(e, patch);
    const n = sel.ref;
    if (patch.name !== undefined) n.name = patch.name;
    if (patch.say !== undefined) n.say = patch.say;
    sceneDirty = true;
    refreshPanel();
    return;
  }
  if (sel.layer === 'building') {
    const b = sel.ref;
    const cur = OV.buildings[b.id] || { cx: Math.round(b.cx * 10) / 10, cy: Math.round(b.cy * 10) / 10 };
    OV.buildings[b.id] = { ...cur, ...patch };
  } else if (sel.layer === 'road') {
    OV.roads[sel.id] = { ...(OV.roads[sel.id] || {}), ...patch };
  } else {
    const key = sel.layer === 'water' ? 'water' : 'lawns';
    OV.areas[key][sel.id] = { ...(OV.areas[key][sel.id] || {}), ...patch };
  }
  persist();
  applyOverrides();
  if (patch.hidden && sel.layer !== 'building') sel = null;
  ctxRef.refresh();
  refreshPanel();
}

/** 删除场景物 / 树：从文档里摘掉，重建后自然消失（自行车 id 不复用） */
function removeSelection() {
  if (!sel || (sel.layer !== 'prop' && sel.layer !== 'tree' && sel.layer !== 'npc')) return;
  const arr = docList(sel.layer);
  const i = arr.findIndex((q) => q.eid === sel.ref.eid);
  if (i >= 0) arr.splice(i, 1);
  if (sel.layer === 'npc') removeRuntimeNpc(ctxRef.npcs, sel.ref);
  sel = null;
  refreshScene();
}

/** 摆放模式：点击地图落一个选中类型的新对象 */
function placeAt(mx, my) {
  if (!placing) return;
  const d = sceneDoc();
  if (!d) return;
  const item = placing.layer === 'prop' ? makeProp(placing.kind, mx, my)
    : placing.layer === 'npc' ? makeNpc(placing.kind, mx, my)
      : makeTree(placing.kind, mx, my);
  if (placing.layer === 'npc') {
    if (!d.npcs) d.npcs = [];
    d.npcs.push(item);
    const n = makeDocNpc(item);
    ctxRef.npcs.push(n);
    sceneDirty = true;
    sel = { layer: 'npc', ref: n, id: n.eid, label: item.kind };
    refreshPanel();
    return;
  }
  (placing.layer === 'prop' ? d.props : d.trees).push(item);
  sceneDirty = true;
  ctxRef.refresh(d);
  const list = placing.layer === 'prop' ? ctxRef.world.props : ctxRef.world.trees;
  const ref = list.find((q) => q.eid === item.eid);
  sel = ref ? { layer: placing.layer, ref, id: ref.eid, label: placing.kind } : null;
  refreshPanel();
}

function refreshPanel() {
  if (!panel) return;
  for (const b of panel.querySelectorAll('#ed-tabs button')) {
    b.classList.toggle('on', b.dataset.layer === layer);
  }
  const isB = sel && sel.layer === 'building';
  const isR = sel && sel.layer === 'road';
  const isA = sel && (sel.layer === 'water' || sel.layer === 'lawn');
  const isP = sel && sel.layer === 'prop';
  const isT = sel && sel.layer === 'tree';
  const isN = sel && sel.layer === 'npc';
  rowName.hidden = !isB;
  rowKind.hidden = !isB;
  rowLv.hidden = !isB;
  rowRoadKind.hidden = !isR;
  rowWidth.hidden = !isR;
  rowPropType.hidden = layer !== 'prop' && !isP;
  rowTreeType.hidden = layer !== 'tree' && !isT;
  rowTreeSize.hidden = layer !== 'tree' && !isT;
  rowNpcKind.hidden = layer !== 'npc';
  rowNpcName.hidden = !isN;
  rowNpcSay.hidden = !isN;
  rowHide.hidden = !sel || isP || isN;   // 场景物 / NPC 的「隐藏」= 删除
  drawBtn.hidden = !(isB || isA);
  placeBtn.hidden = !(layer === 'prop' || layer === 'tree' || layer === 'npc');
  placeBtn.classList.toggle('on', !!placing);
  delBtn.hidden = !sel;
  delBtn.textContent = (isP || isT || isN) ? '删除' : '隐藏';

  const unsaved = [dirty && '地图', sceneDirty && '场景'].filter(Boolean).join('+');
  const state = placing ? `摆放中：${placing.kind} · Esc 退出`
    : drawing ? '绘制中：左键加点，双击或回车完成'
      : unsaved ? '有未保存的修改：' + unsaved : '';

  if (!sel) {
    fieldsNpcEid = null;
    infoEl.textContent = drawing ? '正在绘制…'
      : placing ? `选好类型后点地图即可连续摆放（当前：${placing.kind}）`
        : '未选中：先选图层，再点画面上的对象';
    statusEl.textContent = state;
    return;
  }
  if (isP) {
    propTypeEl.value = sel.ref.kind;
    infoEl.textContent = `物件 ${sel.ref.eid || ''} · ${sel.ref.x.toFixed(1)}, ${sel.ref.y.toFixed(1)}m · ${sel.ref.hl || 0}×${sel.ref.hw || 0}px`;
  } else if (isT) {
    treeTypeEl.value = sel.ref.kind;
    treeSizeEl.value = sel.ref.s || 1;
    infoEl.textContent = `树 ${sel.ref.eid || ''} · ${sel.ref.x.toFixed(1)}, ${sel.ref.y.toFixed(1)}m · 高度 ${sel.ref.s || 1}`;
  } else if (isN) {
    if (fieldsNpcEid !== sel.ref.eid) {
      npcTypeEl.value = sel.ref.kind;
      npcNameEl.value = sel.ref.name || '';
      npcSayEl.value = sel.ref.say || '';
      fieldsNpcEid = sel.ref.eid;
    }
    const kindName = (NPC_TYPES.find((k) => k[0] === sel.ref.kind) || [sel.ref.kind, sel.ref.kind])[1];
    infoEl.textContent = `${kindName} ${sel.ref.eid || ''} · ${(sel.ref.x / PPM).toFixed(1)}, ${(sel.ref.y / PPM).toFixed(1)}m · ${sel.ref.fixed ? '固定' : '沿路行走'}`;
  } else if (isB) {
    const b = sel.ref;
    nameEl.value = b.name || '';
    kindEl.value = b.kind;
    lvEl.value = b.levels || 2;
    hideEl.checked = !!b.hidden;
    infoEl.textContent = `${b.id} · ${Math.round(b.area)}㎡ · ${Math.round(b.w)}×${Math.round(b.h)}m · ${b.ring.length} 点`;
  } else if (isR) {
    const r = sel.ref;
    roadKindEl.value = r.kind;
    widthEl.value = r.w;
    hideEl.checked = !!r.hidden;
    infoEl.textContent = `道路 #${sel.id} · ${r.pts.length} 个点`;
  } else {
    hideEl.checked = !!sel.ref.hidden;
    infoEl.textContent = `${sel.layer} #${sel.id} · ${sel.ref.pts.length} 个顶点`;
  }
  statusEl.textContent = state;
}

function toggle(force) {
  if (!enabled) return;
  mode = force === undefined ? !mode : force;
  if (!panel) buildUI();
  panel.hidden = !mode;
  btn.classList.toggle('on', mode);
  if (!mode) { sel = null; drawing = null; placing = null; drag = null; }
  refreshPanel();
}

/* ---------------- 画多边形 ---------------- */

function startDraw() {
  if (!sel) return;
  if (!(sel.layer === 'building' || sel.layer === 'water' || sel.layer === 'lawn')) return;
  placing = null;
  drag = null;
  drawing = { target: sel, pts: [] };
  refreshPanel();
  statusEl.textContent = '左键加点 · 双击或回车完成 · Backspace 撤点 · Esc 取消';
}

function finishDraw() {
  if (!drawing || drawing.pts.length < 3) { drawing = null; refreshPanel(); return; }
  const pts = drawing.pts.map((p) => [+p[0].toFixed(1), +p[1].toFixed(1)]);
  const t = drawing.target;
  drawing = null;
  sel = t;
  setField({ poly: pts });
}

/* ---------------- 拖动 ---------------- */

function snapshotOf(s) {
  if (!s || !s.ref) return null;
  if (s.layer === 'prop' || s.layer === 'tree') return { x: s.ref.x, y: s.ref.y };
  if (s.layer === 'npc') return { x: s.ref.x / PPM, y: s.ref.y / PPM };
  const pts = s.layer === 'building' ? s.ref.ring : s.ref.pts;
  return { pts: pts.map((p) => [p[0], p[1]]) };
}

/** 拖动过程中按「起始快照 + 总位移」写位置，避免逐帧累积漂移 */
function applyDrag(d, mx, my) {
  const dx = mx - d.start[0], dy = my - d.start[1];
  const s = d.sel;
  if (!s || !s.ref || !d.snap) return;
  if (s.layer === 'prop' || s.layer === 'tree') {
    const x = +(d.snap.x + dx).toFixed(3), y = +(d.snap.y + dy).toFixed(3);
    const e = docEntry(s);
    if (e) { e.x = x; e.y = y; }
    ctxRef.world.moveEntity(s.layer === 'prop', s.ref, x, y);
    sceneDirty = true;
    return;
  }
  if (s.layer === 'npc') {
    const x = +(d.snap.x + dx).toFixed(3), y = +(d.snap.y + dy).toFixed(3);
    const e = docEntry(s);
    if (e) { e.x = x; e.y = y; e.fixed = true; }
    const n = s.ref;
    n.x = x * PPM; n.y = y * PPM;
    n.fixed = true; n.moving = false;
    n.road = null; n.track = null; n.partner = null; n.bench = null; n.board = null;
    sceneDirty = true;
    return;
  }
  const pts = d.snap.pts.map((p) => [+(p[0] + dx).toFixed(2), +(p[1] + dy).toFixed(2)]);
  if (s.layer === 'road') setField({ pts });
  else setField({ poly: pts });
}

/* ---------------- 交互 ---------------- */

export function enableEditor() {
  enabled = true;
  if (!panel) buildUI();
  btn.hidden = false;
}

export function initEditor(ctx) {
  ctxRef = ctx;
  const { canvas, cam } = ctx;

  document.addEventListener('keydown', (e) => {
    if (!enabled) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
    if (e.code === 'KeyO') { e.preventDefault(); toggle(); return; }
    if (e.code === 'Escape' && placing) { placing = null; refreshPanel(); return; }
    if (!drawing) return;
    if (e.code === 'Enter') { e.preventDefault(); finishDraw(); }
    if (e.code === 'Escape') { drawing = null; refreshPanel(); }
    if (e.code === 'Backspace') { e.preventDefault(); drawing.pts.pop(); }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!mode) return;
    const w = toWorld(e, cam);
    if (drawing) { drawing.hoverPt = w; return; }
    if (placing) { hover = null; return; }
    if (drag) {
      if (Math.hypot(w[0] - drag.start[0], w[1] - drag.start[1]) < 0.25) return;
      const now = performance.now();
      if (now - drag.lastAt < 60) return;   // 拖动节流：全量重建很贵
      drag.lastAt = now;
      drag.moved = true;
      applyDrag(drag, w[0], w[1]);
      return;
    }
    hover = pick(w[0], w[1]);
  }, true);

  canvas.addEventListener('pointerdown', (e) => {
    if (!mode) return;
    e.stopPropagation();
    e.preventDefault();
    const w = toWorld(e, cam);
    if (placing) { placeAt(w[0], w[1]); return; }
    if (drawing) { drawing.pts.push(w); return; }
    const p = pick(w[0], w[1]);
    sel = p || sel;
    if (sel) {
      drag = { start: w, snap: snapshotOf(sel), sel, moved: false, lastAt: 0 };
      try { canvas.setPointerCapture(e.pointerId); } catch { /* 合成事件可能不支持 */ }
    }
    refreshPanel();
  }, true);

  const endDrag = () => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    if (moved) refreshPanel();
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('dblclick', (e) => {
    if (!mode || !drawing) return;
    e.preventDefault();
    finishDraw();
  }, true);
}

function toWorld(e, cam) {
  // 用 CSS 尺寸换算（canvas.width 已按 DPR 放大，不能用它，否则缩放/手机 DPR 下会偏）
  const r = ctxRef.canvas.getBoundingClientRect();
  const sx = ((e.clientX - r.left) / r.width) * ctxRef.getW();
  const sy = ((e.clientY - r.top) / r.height) * ctxRef.getH();
  const wx = cam.x + (sx - ctxRef.getW() / 2) / cam.zoom;
  const wy = cam.y + (sy - ctxRef.getH() / 2) / cam.zoom;
  return [wx / PPM, wy / PPM];
}

/* ---------------- 叠加层 ---------------- */

export function drawEditOverlay(g, sx, sy, zoom) {
  if (!mode) return;
  const X = (m) => (m * PPM - sx) * zoom;
  const Y = (m) => (m * PPM - sy) * zoom;

  const outline = (pts, color, width) => {
    g.beginPath();
    for (let i = 0; i < pts.length; i++) {
      if (i === 0) g.moveTo(X(pts[i][0]), Y(pts[i][1]));
      else g.lineTo(X(pts[i][0]), Y(pts[i][1]));
    }
    g.closePath();
    g.strokeStyle = color;
    g.lineWidth = width;
    g.stroke();
  };

  const drawSel = (s, color, width) => {
    if (!s) return;
    if (s.layer === 'npc') {
      // NPC 的 x/y 是像素，其他对象是米
      const px = (s.ref.x - sx) * zoom, py = (s.ref.y - sy) * zoom;
      g.beginPath(); g.arc(px, py, 12, 0, 7);
      g.strokeStyle = color; g.lineWidth = width; g.stroke();
      g.beginPath();
      g.moveTo(px - 5, py); g.lineTo(px + 5, py);
      g.moveTo(px, py - 5); g.lineTo(px, py + 5);
      g.stroke();
      return;
    }
    if (s.layer === 'prop' || s.layer === 'tree') {
      const px = X(s.ref.x), py = Y(s.ref.y);
      g.beginPath(); g.arc(px, py, s.layer === 'tree' ? 12 : 9, 0, 7);
      g.strokeStyle = color; g.lineWidth = width; g.stroke();
      g.beginPath();
      g.moveTo(px - 5, py); g.lineTo(px + 5, py);
      g.moveTo(px, py - 5); g.lineTo(px, py + 5);
      g.stroke();
      return;
    }
    if (s.layer === 'road') {
      const pts = s.ref.pts;
      g.beginPath();
      for (let i = 0; i < pts.length; i++) {
        if (i === 0) g.moveTo(X(pts[i][0]), Y(pts[i][1]));
        else g.lineTo(X(pts[i][0]), Y(pts[i][1]));
      }
      g.strokeStyle = color;
      g.globalAlpha = 0.3;
      g.lineWidth = Math.max(4, s.ref.w * PPM * zoom);
      g.stroke();
      g.globalAlpha = 1;
      g.lineWidth = width;
      g.stroke();
      return;
    }
    outline(s.layer === 'building' ? s.ref.ring : s.ref.pts, color, width);
  };

  drawSel(hover, 'rgba(255,255,255,.8)', 2);
  drawSel(sel, '#e8442e', 2.5);

  if (drawing && drawing.pts.length) {
    const pts = drawing.pts;
    g.beginPath();
    g.moveTo(X(pts[0][0]), Y(pts[0][1]));
    for (let i = 1; i < pts.length; i++) g.lineTo(X(pts[i][0]), Y(pts[i][1]));
    if (drawing.hoverPt) g.lineTo(X(drawing.hoverPt[0]), Y(drawing.hoverPt[1]));
    g.strokeStyle = '#e8442e';
    g.lineWidth = 2;
    g.setLineDash([6, 4]);
    g.stroke();
    g.setLineDash([]);
    if (pts.length > 2) {
      g.beginPath();
      g.moveTo(X(pts[0][0]), Y(pts[0][1]));
      for (let i = 1; i < pts.length; i++) g.lineTo(X(pts[i][0]), Y(pts[i][1]));
      g.closePath();
      g.fillStyle = 'rgba(232,68,46,.12)';
      g.fill();
    }
    for (const p of pts) {
      g.beginPath();
      g.arc(X(p[0]), Y(p[1]), 3.5, 0, 7);
      g.fillStyle = '#fff';
      g.fill();
      g.strokeStyle = '#e8442e';
      g.lineWidth = 1.5;
      g.stroke();
    }
  }
}
