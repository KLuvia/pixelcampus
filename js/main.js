import { MAP, PPM, WORLD_W, WORLD_H, BUILDINGS, SPOTS, INTERIORS, BLOCK_M, BLOCKS_X, BLOCKS_Y, blockOf, blockLabel, HOT_SPOTS, spotTier, MAP_VARIANT } from './world.js';
import { WorldRenderer } from './render.js';
import { Interior } from './interiors.js';
import { getSprite, drawPreview, SPRITE_W, SPRITE_H, LOOK_OPTIONS, drawBike, BIKE_COLORS } from './sprites.js';
import { objectName } from './objects.js';
import { createNpcs, updateNpcs, CHATTER, worldTime, setTimeOffset, npcToDoc, applyNpcDoc, NPC_TYPES } from './npcs.js';
import { BusFleet, DWELL } from './bus.js';
import { openNpcDialog, openPropDialog, openInfo, closeDialog, dialogOpen, updateDialog, NPC_LABEL, COUPLE_LINE } from './dialog.js';
import { Net } from './net.js';
import { loadOverrides, initEditor, drawEditOverlay, enableEditor } from './edit.js';
import { loadSceneDoc, adoptGenerated, adoptNpcs, saveSceneDoc, sceneDoc, sceneFromFile, sceneFile } from './scene.js';

/* ---------------- 基础 ---------------- */
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
let W = 0, H = 0, DPR = 1;
let zoomOverride = null;

/** 画质档位：影响渲染倍率、花草细节与分块缓存上限 */
let quality = localStorage.getItem('thu-quality') || 'mid';
const QUALITY_DPR = { low: 1, mid: 1.5, high: 2 };

function resize(keepZoom = false) {
  DPR = Math.min(window.devicePixelRatio || 1, QUALITY_DPR[quality] ?? 2);
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = Math.floor(W * DPR);
  canvas.height = Math.floor(H * DPR);
  canvas.style.width = W + 'px';
  canvas.style.height = H + 'px';
  if (!keepZoom) cam.zoom = zoomOverride ?? clamp(W / 1250, 0.95, 2.0);
}
window.addEventListener('resize', () => { resize(true); drawMinimap(); });

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function lerp(a, b, t) { return a + (b - a) * t; }

await loadOverrides();          // 先套用人工修正，再建世界（碰撞栅格要用到）
// 场景物只读本地文档，不再每次现场随机生成。首次运行生成一次后立刻落盘。
let sceneDocLoaded = await loadSceneDoc();
const world = new WorldRenderer(sceneDocLoaded);
let needInitialSave = false;
if (!sceneDocLoaded) {
  sceneDocLoaded = adoptGenerated(world.trees, world.props);
  world.applyScene(sceneDocLoaded);
  needInitialSave = true;
}

/** 找到离 (x, y) 最近的可站立位置（避免出生/传送落到水里或楼里） */
function snapWalkable(x, y, maxR = 70) {
  if (world.canStand(x, y)) return [x, y];
  for (let r = 5; r <= maxR; r += 5) {
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      const px = x + Math.cos(a) * r;
      const py = y + Math.sin(a) * r;
      if (world.canStand(px, py)) return [px, py];
    }
  }
  return [x, y];
}
const npcs = createNpcs(world);
// NPC 也纳入同一份场景文档：旧文档升级时补进当前生成的序列，其他情况按文档覆盖
if (!sceneDocLoaded.npcs || !sceneDocLoaded.npcs.length) {
  adoptNpcs(npcs.map(npcToDoc));
  needInitialSave = true;   // 旧版文档升级：把 NPC 序列持久化进去
} else applyNpcDoc(npcs, sceneDocLoaded.npcs);
if (needInitialSave) {
  try { await saveSceneDoc(); }
  catch (e) { console.warn('首次场景文档写入失败，下次进入会重新生成：', e); }
}
const fleet = new BusFleet(world.busRoutes);

/* ---------------- 补传送点：按区块查漏 ---------------- */
function findOpenNear(px, py) {
  for (let r = 0; r <= 140; r += 14) {
    const steps = r === 0 ? 1 : Math.max(8, Math.round(r / 4));
    for (let k = 0; k < steps; k++) {
      const a = (k / steps) * Math.PI * 2;
      const x = px + Math.cos(a) * r, y = py + Math.sin(a) * r;
      if (x < 120 || y < 120 || x > WORLD_W - 120 || y > WORLD_H - 120) continue;
      if (world.canStand(x, y, 6)) return { x, y };
    }
  }
  return null;
}

function addCoverageSpots() {
  const named = BUILDINGS.filter((b) => b.name);
  const base = SPOTS.slice();
  const added = [];
  for (let j = 1; j <= BLOCKS_Y; j++) {
    for (let i = 1; i <= BLOCKS_X; i++) {
      const cx = (i - 0.5) * BLOCK_M, cy = (j - 0.5) * BLOCK_M;
      let near = 1e9;
      for (const s of SPOTS) near = Math.min(near, Math.hypot(s.x - cx, s.y - cy));
      if (near < 330) continue;      // 这块附近已经有传送点了
      const pos = findOpenNear(cx * PPM, cy * PPM);
      if (!pos) continue;
      // 用最近的命名建筑做名字，找不到就用区块号
      let nb = null, nd = 1e9;
      for (const b of named) {
        const d = Math.hypot(b.cx - pos.x / PPM, b.cy - pos.y / PPM);
        if (d < nd) { nd = d; nb = b; }
      }
      let name = nd < 320 ? nb.name + '附近' : blockLabel(i, j);
      if (SPOTS.some((s) => s.name === name)) name = blockLabel(i, j);
      const spot = {
        id: 'b' + i + '_' + j,
        name,
        x: pos.x / PPM,
        y: pos.y / PPM,
        kind: 'extra',
        desc: '校园周边补充点',
        block: blockLabel(i, j),
      };
      SPOTS.push(spot);
      added.push(spot);
    }
  }
  return added;
}
const EXTRA_SPOTS = addCoverageSpots();

/** 缩略图上标名字的"主要建筑"：有名 + 体量够大（比传送点多、比靠近浮现的少） */
const MAJOR_BUILDINGS = BUILDINGS
  .filter((b) => b.name && !b.hidden && b.area >= 1400)
  .map((b) => ({ name: b.name.length > 9 ? b.name.slice(0, 9) + '…' : b.name, x: b.cx, y: b.cy }));

/** 有名字的建筑：预存像素坐标和屋顶高度，用于"靠近时浮出名字" */
const NAMED_BUILDINGS = BUILDINGS
  .filter((b) => b.name && !b.hidden)
  .map((b) => ({ b, x: b.cx * PPM, y: b.cy * PPM, lift: world.roofLift(b) }));

/* ---------------- 状态 ---------------- */
// 默认出生点：二校门南侧（面向校园）
const SPAWN = { x: MAP.spawn.x, y: MAP.spawn.y };
const START = snapWalkable(SPAWN.x * PPM, SPAWN.y * PPM, 90);
const cam = { x: START[0], y: START[1], zoom: 2.2 };
initEditor({
  canvas, cam, world, npcs,
  getW: () => W, getH: () => H,
  // 传场景文档时同时刷新树与场景物；仅建筑/道路编辑时 doc 为空
  refresh: (doc) => { world.reload(doc || null); picker.base = null; },
  syncHash: refreshSceneHash,
});

const self = {
  x: START[0],
  y: START[1],
  dir: 'up',
  moving: false,
  look: { hair: 0, shirt: 4, pants: 0, skin: 0 },
  name: '',
  bubble: null,
  animT: 0,
  place: 'thu',          // thu = 室外；建筑id:楼层 = 室内
  riding: null,          // 正在骑的自行车 prop
  sitting: null,         // 正在坐的长椅 prop
  rideColor: '#3f7fc4',
  rideDist: 0,
};

/** 正在室内时的上下文 { b, it, floor } */
let inside = null;

/** sid -> {x,y,tx,ty,dir,moving,look,name,bubble,place} */
const remotes = new Map();
let lastClockSync = 0;

/** 加入时套用服务端的场景物快照：别人骑走的车隐藏，别人停下的车挪到新位置 */
function applyBikeSnapshot(list) {
  if (!Array.isArray(list)) return;
  for (const b of list) {
    if (!b || !b.id) continue;
    if (b.state === 'taken') world.setBikeHidden(b.id, true);
    else if (b.state === 'at') world.relocateBike(b.id, b.x, b.y, b.ang);
  }
}

/**
 * 场景指纹：把"画面里有什么、分别在哪"压成一个短 hash，交给服务端和房间其他人比对。
 * 只比数量会漏掉"数量一样但坐标全变"的情况——人工编辑覆盖层没加载成功时正是如此：
 * rand() 序列错位，锥桶/路障/告示牌数量不变却全跑到别处去了。
 */
function computeSceneHash() {
  let h = 2166136261;
  const mix = (s) => { for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } };
  mix(MAP_VARIANT + '|' + BUILDINGS.length + '|');
  // 树也纳入指纹：编辑器改树种 / 挪树 / 隐藏树后，其他客户端会收到对齐提示
  for (const t of world.trees) mix(`t,${t.kind},${t.x.toFixed(2)},${t.y.toFixed(2)};`);
  for (const p of world.props) mix(`${p.kind},${p.x.toFixed(2)},${p.y.toFixed(2)};`);
  // NPC 的名字、台词、固定位置都影响所有玩家看到的场景
  for (const n of npcs) mix(`n,${n.kind},${n.name || ''},${n.say || ''},${n.fixed ? 1 : 0},${(n.x / PPM).toFixed(2)},${(n.y / PPM).toFixed(2)};`);
  return (h >>> 0).toString(36);
}
let SCENE_HASH = computeSceneHash();
/** 编辑器保存后重算并通知服务端，让在线玩家立刻收到场景不一致提示 */
function refreshSceneHash() {
  SCENE_HASH = computeSceneHash();
  if (net && net.updateSceneHash) net.updateSceneHash(SCENE_HASH);
  return SCENE_HASH;
}

/** 场景不一致时的一键修复按钮（切换地图版本 / 强制刷新） */
function showSyncHint(text, onClick) {
  if (document.getElementById('variant-hint')) return;
  const el = document.createElement('button');
  el.id = 'variant-hint';
  el.textContent = text;
  el.addEventListener('click', onClick);
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 20000);
}

/** 和房间用的不是同一张地图时，给一个一键切换按钮（场景物不同十有八九是这个原因） */
function showVariantHint(roomVariant) {
  showSyncHint(`切换为房间的「${roomVariant}」版地图`, () => {
    const u = new URL(location.href);
    if (roomVariant === 'xml') u.searchParams.delete('map');
    else u.searchParams.set('map', roomVariant);
    location.replace(u.href);
  });
}

const net = new Net({
  onStatus: (s) => setStatus(s),
  onWelcome: (m) => {
    // 用服务端时间校准世界时钟（往返延迟取一半做补偿），否则两台设备时钟差几秒，
    // 校园巴士 / NPC 的位置就会差出几十米
    setTimeOffset(m.tick + (m.rtt || 0) / 2 - Date.now());
    remotes.clear();
    for (const p of m.players) addRemote(p, true);
    document.getElementById('online-count').textContent = m.count ?? (remotes.size + 1);
    // 场景物状态：别人骑走的车不再显示，别人停下的车出现在新位置
    applyBikeSnapshot(m.bikes);
    // 地图版本不一致时提醒：不同的 ?map= 看到的是两套完全不同的场景
    if (m.roomVariant && m.roomVariant !== MAP_VARIANT) {
      pushSystem(`房间使用「${m.roomVariant}」版地图，你打开的是「${MAP_VARIANT}」版，场景会与他人不一致。点下方按钮可切换。`);
      showVariantHint(m.roomVariant);
    }
    // 最近 24 小时的广播（服务端只推最近一段，更早的往上翻）
    chatLinesEl.innerHTML = '';
    chatOldestTs = 0;
    chatNoMore = false;
    chatMoreBusy = false;
    if (m.chat && m.chat.length) {
      for (const l of m.chat) appendChatLine(l, true);
      chatLinesEl.scrollTop = chatLinesEl.scrollHeight;
    }
    pushSystem(`欢迎来到清华园，当前 ${m.count ?? remotes.size + 1} 人在线。`);
    for (const p of m.players) logDev(`在线 · ${p.name}`);
    logDev(`自己进入 · ${self.name}`);
  },
  onEnter: (players) => {
    for (const p of players) addRemote(p, false);
    document.getElementById('online-count').textContent = remotes.size + 1;
    for (const p of players) logDev(`${p.name} 进入校园`);
  },
  onLeave: (sid, count) => {
    const r = remotes.get(sid);
    if (r) {
      pushSystem(`${r.name} 离开了校园`);
      logDev(`${r.name} 离开校园`);
    }
    remotes.delete(sid);
    document.getElementById('online-count').textContent = count ?? (remotes.size + 1);
  },
  onPositions: (entries) => {
    for (const [sid, x, y, dir, moving, pose] of entries) {
      if (sid === mySid) continue;
      const r = remotes.get(sid);
      if (!r) continue;
      r.tx = x; r.ty = y; r.dir = dir; r.moving = !!moving;
      r.pose = pose || '';
    }
  },
  // 别人的自行车状态：骑走 → 本地隐藏；停下 → 挪到新位置（于是你也能骑走它）
  onClock: (m) => { if (m.tick) setTimeOffset(m.tick - Date.now()); },
  // 每 15 秒用位置广播里的服务端时间兜底校准一次（抵消时钟漂移，避免巴士越飘越远）
  onServerTick: (tick) => {
    const now = Date.now();
    if (now - lastClockSync < 15000) return;
    lastClockSync = now;
    setTimeOffset(tick - now);
  },
  // 服务端按多数派比对场景指纹，谁不一致就给谁发；客户端负责给一键修复入口
  onSys: (text) => {
    if (!text) return;
    pushSystem(text);
    if (/场景.*不一致|场景物数量/.test(text)) {
      showSyncHint('强制刷新以对齐场景', () => {
        const u = new URL(location.href);
        u.searchParams.set('_sync', Date.now().toString(36));
        location.replace(u.href);
      });
    }
  },
  onBike: (m) => {
    if (m.act === 'take') world.setBikeHidden(m.id, true);
    else if (m.act === 'at') world.relocateBike(m.id, m.x, m.y, m.ang);
    else if (m.act === 'release') world.resetBike(m.id);
  },
  onChat: (line) => {
    appendChatLine(line);
    if (line.sid === mySid) {
      self.bubble = { text: line.text, until: performance.now() + 7000 };
    } else {
      const r = remotes.get(line.sid);
      if (r) r.bubble = { text: line.text, until: performance.now() + 7000 };
    }
    if (!chatOpen) bumpBadge();
  },
  onCount: (c) => { document.getElementById('online-count').textContent = c; },
  onChatHistory: (m) => { prependChatLines(m.lines || []); },
  onCorrect: (x, y) => { self.x = x; self.y = y; },
  onProfile: (p) => {
    const r = remotes.get(p.sid);
    if (r) { r.look = p.look; r.name = p.name; }
  },
  onPlace: (sid, place) => {
    const r = remotes.get(sid);
    if (r) r.place = place || 'thu';
  },
  onTeleport: (sid, x, y) => {
    const r = remotes.get(sid);
    if (r) { r.x = r.tx = x; r.y = r.ty = y; }
  },
  onFull: () => { pushSystem('校园暂时满了，稍后再试试。'); },
});

let mySid = null;
let status = 'idle';

function addRemote(p) {
  remotes.set(p.sid, {
    x: p.x, y: p.y, tx: p.x, ty: p.y,
    dir: p.dir || 'down', moving: false,
    look: p.look || { hair: 0, shirt: 4, pants: 0, skin: 0 },
    name: p.name || '游客',
    bubble: null,
    place: p.place || 'thu',
    pose: p.pose || '',
    animT: Math.random() * 1000,
  });
}

/* ---------------- 输入 ---------------- */
const held = new Set();
const CODE_DIR = {
  KeyW: 'up', ArrowUp: 'up',
  KeyS: 'down', ArrowDown: 'down',
  KeyA: 'left', ArrowLeft: 'left',
  KeyD: 'right', ArrowRight: 'right',
};
let shiftHeld = false;
/** 常驻跑步开关：解决"Shift + 两个方向键"在部分键盘上按不出来（键盘矩阵冲突）的问题 */
let runLatch = false;

function updateRunBtn() {
  const b = document.getElementById('btn-run');
  if (!b) return;
  b.textContent = runLatch ? '跑步' : '步行';
  b.classList.toggle('on', runLatch);
}
function toggleRun() { runLatch = !runLatch; updateRunBtn(); }

function onKey(e, down) {
  if (e.target && e.target.tagName === 'INPUT') return;
  const dir = CODE_DIR[e.code];
  if (dir) {
    e.preventDefault();
    if (down) held.add(dir); else held.delete(dir);
    return;
  }
  if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') { shiftHeld = down; return; }
  if (!down) return;
  if (e.code === 'KeyR') { toggleRun(); return; }
  if (e.code === 'KeyF') { useProp(); return; }
  if (e.code === 'KeyM') { toggleMap(); return; }
  if (e.key === 'Enter') { toggleChat(true); return; }
  if (e.code === 'KeyE') { doInteract(); return; }
}

document.addEventListener('keydown', (e) => onKey(e, true));
document.addEventListener('keyup', (e) => onKey(e, false));
window.addEventListener('blur', () => { held.clear(); shiftHeld = false; });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { held.clear(); shiftHeld = false; }
});
window.addEventListener('focus', () => { held.clear(); shiftHeld = false; });

const joy = { x: 0, y: 0, active: false };
(function setupStick() {
  const wrap = document.getElementById('stick');
  const base = wrap.querySelector('.stick-base');
  const knob = wrap.querySelector('.stick-knob');
  if (!matchMedia('(pointer: coarse)').matches && !new URLSearchParams(location.search).has('touch')) return;
  wrap.hidden = false;
  let id = null, cx = 0, cy = 0;
  const R = 40;
  base.addEventListener('pointerdown', (e) => {
    id = e.pointerId; try { base.setPointerCapture(id); } catch {}
    const r = base.getBoundingClientRect();
    cx = r.left + r.width / 2; cy = r.top + r.height / 2;
    joy.active = true; move(e);
  });
  base.addEventListener('pointermove', (e) => { if (e.pointerId === id) move(e); });
  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null; joy.active = false; joy.x = 0; joy.y = 0;
    knob.style.transform = 'translate(0,0)';
  };
  base.addEventListener('pointerup', end);
  base.addEventListener('pointercancel', end);
  function move(e) {
    let dx = e.clientX - cx, dy = e.clientY - cy;
    const d = Math.hypot(dx, dy) || 1;
    const k = Math.min(1, R / d);
    dx *= k; dy *= k;
    joy.x = dx / R; joy.y = dy / R;
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
  }
})();

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  cam.zoom = clamp(cam.zoom * (e.deltaY > 0 ? 0.92 : 1.08), 0.9, 4.0);
}, { passive: false });

/* ---------------- 登录与外观 ---------------- */
const stored = (() => {
  try { return JSON.parse(localStorage.getItem('thu:profile') || 'null'); } catch { return null; }
})();
if (stored) {
  if (stored.name) document.getElementById('nick').value = stored.name;
  if (stored.look) Object.assign(self.look, stored.look);
}

function renderLookLabels() {
  for (const k of ['hair', 'shirt', 'pants', 'skin']) {
    document.getElementById('look-' + k).textContent = `${(self.look[k] % LOOK_OPTIONS[k]) + 1}/${LOOK_OPTIONS[k]}`;
  }
}
renderLookLabels();

document.querySelectorAll('.look-row button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const k = btn.dataset.look;
    const d = Number(btn.dataset.dir);
    self.look[k] = (self.look[k] + d + LOOK_OPTIONS[k]) % LOOK_OPTIONS[k];
    renderLookLabels();
  });
});

const previewCanvas = document.getElementById('preview');
function previewLoop() {
  if (document.getElementById('login').hidden) return;
  drawPreview(previewCanvas, self.look, 'down', 6);
  requestAnimationFrame(previewLoop);
}
previewLoop();

const loginEl = document.getElementById('login');
const enterBtn = document.getElementById('enter-btn');
document.getElementById('nick').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') startGame();
});
enterBtn.addEventListener('click', startGame);

const params = new URLSearchParams(location.search);
if (params.has('x')) self.x = Number(params.get('x')) || self.x;
if (params.has('y')) self.y = Number(params.get('y')) || self.y;
if (params.has('zoom')) { zoomOverride = Number(params.get('zoom')) || null; resize(); }
cam.x = self.x; cam.y = self.y;

const DEV_KEY = 'Karry好帅';   // 开发者入口口令（区分大小写，只在第一次输入时生效）

function startGame() {
  const nameInput = document.getElementById('nick');
  const raw = (nameInput.value || '').trim();

  // 第一次填昵称时命中口令 → 开启开发者模式，并要求重新起名
  if (!devAsked && raw === DEV_KEY) {
    devAsked = true;
    devMode = true;
    nameInput.value = '';
    const hint = document.getElementById('login-hint');
    hint.hidden = false;
    hint.textContent = '已进入开发者模式。请重新输入一个昵称（这次不会再触发任何效果）。';
    nameInput.focus();
    return;
  }

  const name = raw.slice(0, 12) || ('游客' + Math.floor(Math.random() * 900 + 100));
  self.name = name;
  const look = { ...self.look };
  try { localStorage.setItem('thu:profile', JSON.stringify({ name, look })); } catch {}
  loginEl.hidden = true;
  nameInput.blur();
  // 直接出生在默认出生点，不再让玩家先选点（地图随时可以点开）
  beginPlay();
  showMapTip();
  if (devMode) enableDev();
}

/** 首次进入时提一句"地图在哪、能传送"，7 秒后自动收起 */
let tipTimer = 0;
function showMapTip() {
  const el = document.getElementById('map-tip');
  if (!el) return;
  let seen = false;
  try { seen = localStorage.getItem('thu:tip:map') === '1'; } catch {}
  if (seen) return;
  el.hidden = false;
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => {
    el.hidden = true;
    try { localStorage.setItem('thu:tip:map', '1'); } catch {}
  }, 7000);
}
document.getElementById('map-tip-close').addEventListener('click', () => {
  document.getElementById('map-tip').hidden = true;
  clearTimeout(tipTimer);
  try { localStorage.setItem('thu:tip:map', '1'); } catch {}
});

function beginPlay() {
  const look = { ...self.look };
  net.connect({ name: self.name, look, x: self.x, y: self.y, dir: self.dir, place: 'thu', dev: devMode, variant: MAP_VARIANT, propsN: world.props.length, sceneHash: SCENE_HASH });
  setTimeout(() => { if (status !== 'online') pushSystem('正在连接校园服务器…'); }, 1200);
}

if (params.has('auto')) {
  document.getElementById('nick').value = params.get('name') || '游客' + Math.floor(Math.random() * 900 + 100);
  setTimeout(startGame, 60);
}

/* ---------------- 地图选点（进入 / 传送） ---------------- */
const picker = {
  el: document.getElementById('map-picker'),
  canvas: document.getElementById('picker-map'),
  list: document.getElementById('spot-list'),
  title: document.getElementById('picker-title'),
  hint: document.getElementById('picker-hint'),
  mode: 'teleport',
  sel: SPOTS[0],
  base: null,
  view: { k: 1, x: 0, y: 0 },
  bikes: null,
  bikeSel: null,
  query: '',
  layers: { bikes: false, bus: true, props: {}, base: { buildings: true, roads: true, water: true, lawns: true, grounds: true } },
};

function buildAtlas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  const kx = w / (WORLD_W / PPM), ky = h / (WORLD_H / PPM);
  g.fillStyle = '#7fb96b';
  g.fillRect(0, 0, w, h);
  const LB = (picker.layers && picker.layers.base) || {};
  g.fillStyle = '#88c473';
  if (LB.lawns !== false) for (const l of MAP.lawns) {
    if (l.hidden) continue;
    g.beginPath(); g.moveTo(l.pts[0][0] * kx, l.pts[0][1] * ky);
    for (let i = 1; i < l.pts.length; i++) g.lineTo(l.pts[i][0] * kx, l.pts[i][1] * ky);
    g.closePath(); g.fill();
  }
  g.fillStyle = '#4f9ec3';
  if (LB.water !== false) for (const wt of MAP.water) {
    if (wt.hidden) continue;
    g.beginPath(); g.moveTo(wt.pts[0][0] * kx, wt.pts[0][1] * ky);
    for (let i = 1; i < wt.pts.length; i++) g.lineTo(wt.pts[i][0] * kx, wt.pts[i][1] * ky);
    g.closePath(); g.fill();
  }
  g.strokeStyle = '#c9c6bd';
  g.lineCap = 'round';
  if (LB.roads !== false) for (const r of MAP.roads) {
    if (r.hidden) continue;
    g.lineWidth = Math.max(1, r.w * kx * 0.9);
    g.beginPath(); g.moveTo(r.pts[0][0] * kx, r.pts[0][1] * ky);
    for (let i = 1; i < r.pts.length; i++) g.lineTo(r.pts[i][0] * kx, r.pts[i][1] * ky);
    g.stroke();
  }
  // 运动场地
  g.fillStyle = '#e6da5f';
  if (LB.grounds !== false)
  for (const gr of (MAP.grounds || [])) {
    if (gr.hidden) continue;
    g.beginPath(); g.moveTo(gr.pts[0][0] * kx, gr.pts[0][1] * ky);
    for (let i = 1; i < gr.pts.length; i++) g.lineTo(gr.pts[i][0] * kx, gr.pts[i][1] * ky);
    g.closePath(); g.fill();
  }
  // 建筑：按官方图的用地配色
  const CLS_FILL = { academic: '#a883b8', dorm: '#8ec4b7', residence: '#dda552', sports: '#dcd05e' };
  if (LB.buildings !== false) for (const b of BUILDINGS) {
    if (b.hidden) continue;
    g.fillStyle = CLS_FILL[b.cls] || (b.kind === 'library' ? '#b3a487' : '#b0aab4');
    g.beginPath();
    g.moveTo(b.ring[0][0] * kx, b.ring[0][1] * ky);
    for (let i = 1; i < b.ring.length; i++) g.lineTo(b.ring[i][0] * kx, b.ring[i][1] * ky);
    g.closePath(); g.fill();
  }
  return c;
}

/* 自行车停放点：把 props 里的单车按 40m 网格聚成"停车点"，只做标记，不能传送 */
function bikeSpots() {
  if (picker.bikes) return picker.bikes;
  const cell = 40;
  const m = new Map();
  for (const p of world.props) {
    if (p.kind !== 'bike') continue;
    const k = Math.floor(p.x / cell) + ',' + Math.floor(p.y / cell);
    let e = m.get(k);
    if (!e) { e = { x: 0, y: 0, n: 0 }; m.set(k, e); }
    e.x += p.x; e.y += p.y; e.n++;
  }
  picker.bikes = [...m.values()].map((e) => ({ x: e.x / e.n, y: e.y / e.n, n: e.n }));
  return picker.bikes;
}

/* ---------------- 地图图标：全部用屏幕像素，缩放时大小不变 ---------------- */
const SPOT_R = [7.5, 6, 4.6, 3.6];        // 主出生点 / 热门 / 有名 / 补充点
const SPOT_COLOR = '#b8442f';             // 传送点统一色
const PLAYER_COLOR = '#2f6fa8';           // 真人玩家统一色
const MAP_FONT = 'ui-monospace, "Noto Sans Mono CJK SC", monospace';

function rrPath(g, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

/** 文字浮板的位置与尺寸（不绘制，用于防重叠） */
function plateRect(g, text, sx, sy, opt = {}) {
  const size = opt.size || 10;
  g.font = `${opt.bold === false ? 500 : 600} ${size}px ${MAP_FONT}`;
  const pad = opt.pad === undefined ? 8 : opt.pad;
  const tw = g.measureText(text).width;
  const w = tw + pad, h = size + 5;
  return { x: sx - w / 2, y: sy - h - (opt.gap === undefined ? 6 : opt.gap), w, h };
}

/** 在 (sx, sy) 上方画一块文字浮板，返回它占的矩形 */
function drawPlate(g, text, sx, sy, opt = {}) {
  const r = plateRect(g, text, sx, sy, opt);
  const size = opt.size || 10;
  g.font = `${opt.bold === false ? 500 : 600} ${size}px ${MAP_FONT}`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  rrPath(g, r.x, r.y, r.w, r.h, 4);
  g.fillStyle = opt.bg || 'rgba(250,246,236,.88)';
  g.fill();
  if (opt.border) { g.strokeStyle = opt.border; g.lineWidth = 1; g.stroke(); }
  g.fillStyle = opt.color || 'rgba(48,42,32,.92)';
  g.fillText(text, sx, r.y + r.h / 2 + 0.5);
  g.textAlign = 'start';
  g.textBaseline = 'alphabetic';
  return r;
}

/* ---------------- 缩略图的图层 ---------------- */
const PROP_LAYER_COLORS = {
  bin: '#5f7a52', board: '#8a6a3a', vending: '#3f7fc4', locker: '#b07a2a',
  postbox: '#2f6fa8', fountain: '#2f8f8a', hydrant: '#b8442f', cone: '#d9822b',
  cat: '#a06b8a', banner: '#a83a2a', busstop: '#3f7fc4',
};

function initLayerPanel() {
  const btn = document.getElementById('layer-btn');
  const panel = document.getElementById('layer-panel');
  if (!btn || !panel) return;
  for (const box of panel.querySelectorAll('input[data-layer]')) {
    box.checked = !!picker.layers[box.dataset.layer];
  }
  for (const box of panel.querySelectorAll('input[data-base]')) {
    box.checked = picker.layers.base[box.dataset.base] !== false;
  }
  btn.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    btn.classList.toggle('on', !panel.hidden);
    btn.setAttribute('aria-expanded', String(!panel.hidden));
  });
  panel.addEventListener('change', (e) => {
    const box = e.target;
    if (box.dataset.layer) picker.layers[box.dataset.layer] = box.checked;
    else if (box.dataset.prop) picker.layers.props[box.dataset.prop] = box.checked;
    else if (box.dataset.base) {
      picker.layers.base[box.dataset.base] = box.checked;
      picker.base = null;                 // 底图要重画
    }
    drawPicker();
  });
}

initLayerPanel();

/** 场景物按类型分组（每次打开地图重算，骑车后 taken 会变） */
function propsByKind() {
  const out = {};
  for (const p of world.props) {
    if (p.taken) continue;
    if (!p.use && p.kind !== 'busstop') continue;
    (out[p.kind] || (out[p.kind] = [])).push(p);
  }
  return out;
}


function drawPicker() {
  const cv = picker.canvas;
  const g = cv.getContext('2d');
  if (!picker.base) picker.base = buildAtlas(cv.width, cv.height);
  const kx = cv.width / (WORLD_W / PPM), ky = cv.height / (WORLD_H / PPM);
  const v = picker.view;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.imageSmoothingEnabled = false;
  g.clearRect(0, 0, cv.width, cv.height);
  g.fillStyle = '#7fb96b';
  g.fillRect(0, 0, cv.width, cv.height);

  /* ---------- 世界层：底图、区块网格、巴士线路（跟着缩放走） ---------- */
  g.setTransform(v.k, 0, 0, v.k, v.x, v.y);
  g.drawImage(picker.base, 0, 0);
  const bw = BLOCK_M * kx, bh = BLOCK_M * ky;
  g.strokeStyle = 'rgba(70,60,44,.16)';
  g.lineWidth = 1 / v.k;
  for (let i = 1; i < BLOCKS_X; i++) {
    g.beginPath(); g.moveTo(i * bw, 0); g.lineTo(i * bw, cv.height); g.stroke();
  }
  for (let j = 1; j < BLOCKS_Y; j++) {
    g.beginPath(); g.moveTo(0, j * bh); g.lineTo(cv.width, j * bh); g.stroke();
  }
  if (picker.layers.bus && v.k >= 1.4) {
    g.lineWidth = 1.8 / v.k;
    g.globalAlpha = 0.7;
    for (const r of world.busRoutes) {
      g.strokeStyle = r.color;
      g.beginPath();
      g.moveTo(r.pts[0][0] * kx, r.pts[0][1] * ky);
      for (let i = 1; i < r.pts.length; i++) g.lineTo(r.pts[i][0] * kx, r.pts[i][1] * ky);
      g.stroke();
    }
    g.globalAlpha = 1;
  }
  g.setTransform(1, 0, 0, 1, 0, 0);

  /* ---------- 屏幕层：以下所有图标大小固定，只有"显不显示"随缩放变化 ---------- */
  const SX = (xm) => xm * kx * v.k + v.x;
  const SY = (ym) => ym * ky * v.k + v.y;
  const inView = (x, y, pad) => x > -pad && y > -pad && x < cv.width + pad && y < cv.height + pad;
  const taken = [];   // 已占位的文字浮板，避免互相压住
  const free = (r) => !taken.some((q) => !(r.x > q.x + q.w + 2 || r.x + r.w + 2 < q.x || r.y > q.y + q.h + 2 || r.y + r.h + 2 < q.y));

  // 区块编号
  if (v.k >= 1.3) {
    for (let j = 1; j <= BLOCKS_Y; j++) {
      for (let i = 1; i <= BLOCKS_X; i++) {
        const cx2 = SX((i - 0.5) * BLOCK_M), cy2 = SY((j - 0.5) * BLOCK_M);
        if (!inView(cx2, cy2, 24)) continue;
        drawPlate(g, `${i},${j}`, cx2, cy2 + 12, { size: 10, bold: false, gap: 10, bg: 'rgba(252,248,238,.66)', color: 'rgba(72,62,46,.72)' });
      }
    }
  }

  // 主要建筑名（放大后显示）
  if (v.k >= 1.7) {
    for (const b of MAJOR_BUILDINGS) {
      const x = SX(b.x), y = SY(b.y);
      if (!inView(x, y, 70)) continue;
      const opt = { size: 11, bold: false, gap: 12, bg: 'rgba(250,246,236,.7)' };
      const r = plateRect(g, b.name, x, y + 5, opt);
      if (!free(r)) continue;          // 挤在一起就只画能放下的
      taken.push(drawPlate(g, b.name, x, y + 5, opt));
    }
  }

  // 自行车停放点（图层，默认关）
  if (picker.layers.bikes && v.k >= 1.25) {
    for (const b of bikeSpots()) {
      const x = SX(b.x), y = SY(b.y);
      if (!inView(x, y, 10)) continue;
      const half = 5.6, on = picker.bikeSel === b;
      rrPath(g, x - half, y - half, half * 2, half * 2, 2);
      g.fillStyle = 'rgba(255,255,255,.95)';
      g.fill();
      g.strokeStyle = on ? '#2b74a8' : '#2b3a4a';
      g.lineWidth = on ? 2 : 1.2;
      g.stroke();
      // 两个轮子 + 车架
      g.strokeStyle = '#2b3a4a';
      g.lineWidth = 1.1;
      g.beginPath(); g.arc(x - 2.2, y + 1.2, 1.5, 0, 7); g.stroke();
      g.beginPath(); g.arc(x + 2.2, y + 1.2, 1.5, 0, 7); g.stroke();
      g.beginPath();
      g.moveTo(x - 2.2, y + 1.2); g.lineTo(x, y - 1.8); g.lineTo(x + 2.2, y + 1.2);
      g.stroke();
    }
  }

  // 校园巴士：线路站点 + 车辆（图层，默认开）
  if (picker.layers.bus && v.k >= 1.35) {
    for (const r of world.busRoutes) {
      g.strokeStyle = r.color;
      g.lineWidth = 1.4;
      g.fillStyle = '#fff';
      for (const st of r.stops) {
        const x = SX(st.x), y = SY(st.y);
        if (!inView(x, y, 10)) continue;
        rrPath(g, x - 3, y - 3, 6, 6, 1.6);
        g.fill();
        g.stroke();
      }
    }
    for (const b of fleet.buses) {
      const bx = SX(b.x / PPM), by = SY(b.y / PPM);
      if (!inView(bx, by, 10)) continue;
      g.beginPath(); g.arc(bx, by, 4.4, 0, 7);
      g.fillStyle = b.route.color; g.fill();
      g.strokeStyle = '#fdf8ec'; g.lineWidth = 1.6; g.stroke();
    }
  }

  // 场景物（图层，按类型逐项开关）
  if (v.k >= 1.55) {
    const byKind = propsByKind();
    for (const kind of Object.keys(picker.layers.props)) {
      if (!picker.layers.props[kind]) continue;
      const list = byKind[kind];
      if (!list) continue;
      const col = PROP_LAYER_COLORS[kind] || '#6a6a6a';
      g.fillStyle = col;
      g.strokeStyle = 'rgba(255,255,255,.85)';
      g.lineWidth = 0.8;
      for (const p of list) {
        const x = SX(p.x), y = SY(p.y);
        if (!inView(x, y, 6)) continue;
        g.beginPath(); g.arc(x, y, 3.2, 0, 7);
        g.fill();
        g.stroke();
      }
    }
  }

  // 传送点：完全缩小时只留最主要的地点
  const showAll = v.k > 1.02;
  for (const s of SPOTS) {
    const tier = spotTier(s);
    const on = s.id === picker.sel.id;
    // 缩小时本来不显示的普通地点，只要被选中也要浮出来
    if (!showAll && tier > 1 && !on) continue;
    const x = SX(s.x), y = SY(s.y);
    if (!inView(x, y, 24)) continue;
    const r = SPOT_R[tier] * (on ? 1.2 : 1);
    g.beginPath(); g.arc(x, y, r, 0, 7);
    g.fillStyle = SPOT_COLOR;
    g.globalAlpha = on ? 1 : 0.82;
    g.fill();
    g.globalAlpha = 1;
    g.strokeStyle = '#fdf8ec';
    g.lineWidth = 1.6;
    g.stroke();
    if (on) {
      g.beginPath(); g.arc(x, y, r + 4.5, 0, 7);
      g.strokeStyle = 'rgba(184,68,47,.5)';
      g.lineWidth = 2;
      g.stroke();
    }
    // 名称：选中或热门地点（缩小看全图时靠它认路）
    if (on || (tier <= 1 && v.k <= 1.7)) {
      const rect = drawPlate(g, s.name, x, y - r + 1, {
        size: 10, gap: 7,
        bg: on ? 'rgba(184,68,47,.92)' : 'rgba(250,246,236,.9)',
        color: on ? '#fff' : 'rgba(48,42,32,.92)',
      });
      taken.push(rect);
    }
  }

  // 自己：和真人同色，用外圈和「（我）」区分
  {
    const x = SX(self.x / PPM), y = SY(self.y / PPM);
    g.beginPath(); g.arc(x, y, 8.6, 0, 7);
    g.strokeStyle = 'rgba(47,111,168,.45)'; g.lineWidth = 1.6; g.stroke();
    g.beginPath(); g.arc(x, y, 4.2, 0, 7);
    g.fillStyle = PLAYER_COLOR; g.fill();
    g.strokeStyle = '#fdf8ec'; g.lineWidth = 2.4; g.stroke();
    drawPlate(g, `${self.name || '我'}（我）`, x, y - 3, {
      size: 10, gap: 4, bg: 'rgba(47,111,168,.94)', color: '#fff',
    });
    taken.push(plateRect(g, `${self.name || '我'}（我）`, x, y - 3, { size: 10, gap: 4 }));
  }

  /* ---------- 真人玩家：颜色统一、大小统一，昵称浮在图标上方 ---------- */
  const others = [...remotes.values()].filter((r) => (r.place || 'thu') === self.place);
  others.sort((a, b) => Math.hypot(a.x - cam.x, a.y - cam.y) - Math.hypot(b.x - cam.x, b.y - cam.y));
  for (const r of others) {
    const x = SX(r.x / PPM), y = SY(r.y / PPM);
    if (!inView(x, y, 40)) continue;
    g.beginPath(); g.arc(x, y, 4.2, 0, 7);
    g.fillStyle = PLAYER_COLOR; g.fill();
    g.strokeStyle = '#fdf8ec'; g.lineWidth = 1.8; g.stroke();
    const name = (r.name || '玩家').slice(0, 8);
    const rect = plateRect(g, name, x, y - 3, { size: 10, gap: 4 });
    if (!free(rect)) continue;
    taken.push(drawPlate(g, name, x, y - 3, { size: 10, gap: 4, bg: 'rgba(38,58,88,.92)', color: '#f2f7fc' }));
  }
}

/* ---------------- 传送点列表 ---------------- */

/** 按名称/描述搜索，空串返回 null 表示不过滤 */
function spotMatches(q) {
  const key = (q || '').trim().toLowerCase();
  if (!key) return null;
  return SPOTS.filter((s) => `${s.name} ${s.desc || ''} ${s.kind}`.toLowerCase().includes(key));
}

/** 全部传送点：按区块顺序（先从上到下，同一列再从左到右） */
function spotsByBlock() {
  const bk = new Map();
  for (const s of SPOTS) if (!bk.has(s.id)) bk.set(s.id, blockOf(s.x, s.y));
  return SPOTS.slice().sort((a, b) => {
    const A = bk.get(a.id), B = bk.get(b.id);
    return (A.i - B.i) || (A.j - B.j) || a.name.localeCompare(b.name, 'zh');
  });
}

function buildSpotList(q) {
  const query = q === undefined ? (picker.query || '') : q;
  picker.query = query;
  picker.list.innerHTML = '';

  const addItem = (s) => {
    const li = document.createElement('li');
    li.className = 'spot' + (s.id === picker.sel.id ? ' on' : '');
    li.dataset.tier = String(spotTier(s));
    const bk = blockOf(s.x, s.y);
    const blk = blockLabel(bk.i, bk.j);
    // 名字本身就是区块号时不再重复显示标签
    li.innerHTML = `<b>${s.name}</b>${s.name === blk ? '' : `<i class="blk">${blk}</i>`}<span>${s.desc || ''}</span>`;
    li.addEventListener('click', () => {
      picker.sel = s;
      buildSpotList();
      drawPicker();
    });
    picker.list.appendChild(li);
  };
  const addGroup = (title, arr) => {
    if (!arr.length) return;
    const h = document.createElement('li');
    h.className = 'spot-group';
    h.textContent = `${title} · ${arr.length}`;
    picker.list.appendChild(h);
    arr.forEach(addItem);
  };

  const hits = spotMatches(query);
  if (hits) { addGroup('搜索结果', hits); return; }
  addGroup('热门地点', HOT_SPOTS);
  addGroup('全部地点', spotsByBlock());
}
function openPicker(mode) {
  picker.mode = mode;
  picker.view = { k: 1, x: 0, y: 0 };
  // 手机上屏幕小，默认放大到玩家附近，打开就能拖动、也能看清传送点
  if (window.innerWidth < 760) {
    const cv = picker.canvas;
    const kx = cv.width / (WORLD_W / PPM), ky = cv.height / (WORLD_H / PPM);
    const k = 1.45;
    picker.view.k = k;
    picker.view.x = cv.width / 2 - (self.x / PPM) * kx * k;
    picker.view.y = cv.height / 2 - (self.y / PPM) * ky * k;
    clampView();
  }
  picker.bikeSel = null;
  picker.el.hidden = false;
  picker.title.textContent = mode === 'start' ? '选择你的起点' : '传送到';
  picker.hint.textContent = isTouch
    ? '单指拖动 · 双指缩放 · 点圆点传送 · 白色单车=停车点'
    : '滚轮缩放 · 拖动查看 · 点圆点传送 · 白色单车=停车点';
  document.getElementById('picker-go').textContent = mode === 'start' ? '从这里进入' : '传送';
  document.getElementById('picker-cancel').hidden = mode === 'start';
  const searchEl = document.getElementById('spot-search');
  if (searchEl) searchEl.value = '';
  buildSpotList('');
  drawPicker();
}

function closePicker() { picker.el.hidden = true; }

// 传送点搜索
const spotSearch = document.getElementById('spot-search');
if (spotSearch) {
  spotSearch.addEventListener('input', () => buildSpotList(spotSearch.value));
  spotSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { spotSearch.value = ''; buildSpotList(''); return; }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const hits = spotMatches(spotSearch.value);
    if (hits && hits.length) { picker.sel = hits[0]; buildSpotList(); drawPicker(); }
  });
}

/** M 键 / 顶部入口：打开或收起校园地图 */
function toggleMap() {
  if (!loginEl.hidden) return;          // 登录界面时不响应
  if (!picker.el.hidden) { closePicker(); return; }
  openPicker('teleport');
}

document.getElementById('picker-cancel').addEventListener('click', () => {
  if (picker.mode === 'start') return;   // 首次进入必须选点
  closePicker();
});
document.getElementById('picker-go').addEventListener('click', () => {
  const s = picker.sel;
  const [x, y] = snapWalkable(s.x * PPM, s.y * PPM, 80);
  self.x = x; self.y = y;
  cam.x = x; cam.y = y;
  closePicker();
  if (picker.mode === 'start') {
    beginPlay();
  } else {
    if (inside) leaveInterior(false);
    net.teleport(x, y);
    pushSystem(`传送到 ${s.name}`);
  }
});

function canvasPos(e) {
  const r = picker.canvas.getBoundingClientRect();
  return [
    (e.clientX - r.left) / r.width * picker.canvas.width,
    (e.clientY - r.top) / r.height * picker.canvas.height,
  ];
}

function clampView() {
  const v = picker.view, w = picker.canvas.width, h = picker.canvas.height;
  v.x = Math.min(0, Math.max(w - w * v.k, v.x));
  v.y = Math.min(0, Math.max(h - h * v.k, v.y));
}

// 滚轮缩放（以指针为中心）
/** 以画布上某点为锚点缩放地图 */
function zoomPickerAt(cx, cy, nk) {
  const v = picker.view;
  nk = Math.max(1, Math.min(6, nk));
  if (Math.abs(nk - v.k) < 0.001) return;
  v.x = cx - (cx - v.x) * (nk / v.k);
  v.y = cy - (cy - v.y) * (nk / v.k);
  v.k = nk;
  clampView();
  drawPicker();
}

picker.canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const [cx, cy] = canvasPos(e);
  const f = e.deltaY > 0 ? 0.86 : 1.16;
  zoomPickerAt(cx, cy, picker.view.k * f);
}, { passive: false });

// 双指缩放（手机）
let pinch = null;
const touchDist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
const touchMid = (t) => {
  const r = picker.canvas.getBoundingClientRect();
  const k = picker.canvas.width / r.width;
  return [((t[0].clientX + t[1].clientX) / 2 - r.left) * k, ((t[0].clientY + t[1].clientY) / 2 - r.top) * k];
};
picker.canvas.addEventListener('touchstart', (e) => {
  if (e.touches.length === 2) {
    drag = null;
    pinch = { d: touchDist(e.touches), k: picker.view.k, mid: touchMid(e.touches) };
    e.preventDefault();
  }
}, { passive: false });
picker.canvas.addEventListener('touchmove', (e) => {
  if (e.touches.length === 2 && pinch) {
    const r = touchDist(e.touches) / (pinch.d || 1);
    const [mx, my] = touchMid(e.touches);
    zoomPickerAt(mx, my, pinch.k * r);
    e.preventDefault();
  }
}, { passive: false });
picker.canvas.addEventListener('touchend', (e) => {
  if (e.touches.length < 2) pinch = null;
});
picker.canvas.addEventListener('touchcancel', () => { pinch = null; });

// 拖拽平移
let drag = null;
picker.canvas.addEventListener('pointerdown', (e) => {
  if (picker.view.k <= 1.01) return;
  drag = { x: e.clientX, y: e.clientY, vx: picker.view.x, vy: picker.view.y, moved: 0 };
  try { picker.canvas.setPointerCapture(e.pointerId); } catch {}
  picker.canvas.style.cursor = 'grabbing';
});
picker.canvas.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const r = picker.canvas.getBoundingClientRect();
  const k = picker.canvas.width / r.width;
  drag.moved += Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y);
  const v = picker.view;
  v.x = drag.vx + (e.clientX - drag.x) * k;
  v.y = drag.vy + (e.clientY - drag.y) * k;
  clampView();
  drawPicker();
});
picker.canvas.addEventListener('pointerup', (e) => {
  const wasDrag = drag && drag.moved > 6;
  drag = null;
  picker.canvas.style.cursor = 'crosshair';
  if (wasDrag) return;
  const [cx, cy] = canvasPos(e);
  const v = picker.view;
  const mx = (cx - v.x) / v.k, my = (cy - v.y) / v.k;
  const kx = picker.canvas.width / (WORLD_W / PPM), ky = picker.canvas.height / (WORLD_H / PPM);
  let best = null, bd = 1e9;
  for (const s of SPOTS) {
    const d = Math.hypot(s.x * kx - mx, s.y * ky - my);
    if (d < bd) { bd = d; best = s; }
  }
  if (best && bd < 16) {
    picker.sel = best;
    picker.bikeSel = null;
    picker.hint.textContent = isTouch
      ? '单指拖动 · 双指缩放 · 点圆点传送 · 白色单车=停车点'
      : '滚轮缩放 · 拖动查看 · 点圆点传送 · 白色单车=停车点';
    buildSpotList();
    drawPicker();
    return;
  }

  // 开发者：点地图任意位置都能传送
  if (devMode) {
    const wx = mx / kx, wy = my / ky;
    const bk = blockOf(wx, wy);
    picker.sel = {
      id: 'dev', name: '此处', x: wx, y: wy, kind: 'extra',
      desc: `${blockLabel(bk.i, bk.j)} · 开发者指定`,
    };
    picker.bikeSel = null;
    picker.hint.textContent = `已选 ${blockLabel(bk.i, bk.j)} · 点「传送」直接过去`;
    buildSpotList();
    drawPicker();
    return;
  }
  // 没点中传送点，再看是不是点在自行车停放点上：只放大定位，不传送
  let bk = null, bkd = 1e9;
  for (const b of bikeSpots()) {
    const d = Math.hypot(b.x * kx - mx, b.y * ky - my);
    if (d < bkd) { bkd = d; bk = b; }
  }
  if (bk && bkd < Math.max(10, 6 / v.k)) {
    picker.bikeSel = bk;
    const nk = Math.max(v.k, 3);
    v.k = nk;
    v.x = picker.canvas.width / 2 - bk.x * kx * nk;
    v.y = picker.canvas.height / 2 - bk.y * ky * nk;
    clampView();
    picker.hint.textContent = `自行车停放点 · 约 ${bk.n} 辆（这里不能传送，选圆点才能传送）`;
    drawPicker();
  }
});
picker.canvas.addEventListener('pointercancel', () => { drag = null; picker.canvas.style.cursor = 'crosshair'; });

/* ---------------- 室内 / 交互 ---------------- */
const interactEl = document.getElementById('interact');
const placeChip = document.getElementById('place-chip');
let lastPrompt = null;

function enterInterior(b) {
  closeDialog();
  const def = INTERIORS[b.id];
  if (!def) return;
  const it = new Interior(b, def);
  inside = { b, it, floor: 0, prevZoom: cam.zoom };
  cam.zoom = Math.max(cam.zoom, 2.0);
  const d = it.doorInside();
  self.x = (b.x + d.x) * PPM;
  self.y = (b.y + d.y) * PPM;
  cam.x = self.x; cam.y = self.y;
  setPlace(placeId(b.id, 0));
  updatePlaceChip();
  pushSystem(`进入 ${b.name} · ${it.get(0).name}`);
}

function leaveInterior(announce = true) {
  if (!inside) return;
  const b = inside.b;
  self.x = (b.x + b.w / 2) * PPM;
  self.y = (b.y + b.h + 2.5) * PPM;
  cam.x = self.x; cam.y = self.y;
  const z = inside.prevZoom;
  inside = null;
  if (z) cam.zoom = z;
  setPlace('thu');
  updatePlaceChip();
  if (announce) pushSystem(`离开 ${b.name}`);
}

function changeFloor(delta) {
  if (!inside) return;
  const n = inside.it.count;
  const next = (inside.floor + delta + n) % n;
  inside.floor = next;
  const p = inside.it.stairsCenter(next);
  self.x = (inside.b.x + p.x) * PPM;
  self.y = (inside.b.y + p.y) * PPM;
  cam.x = self.x; cam.y = self.y;
  setPlace(placeId(inside.b.id, next));
  updatePlaceChip();
  pushSystem(`${inside.b.name} · ${inside.it.get(next).name}`);
}

function placeId(id, floor) { return id + ':' + floor; }

function setPlace(place) {
  self.place = place;
  net.setPlace(place);
}

function updatePlaceChip() {
  if (!inside) { placeChip.hidden = true; return; }
  placeChip.hidden = false;
  placeChip.textContent = `${inside.b.name} · ${inside.it.get(inside.floor).name}`;
}

function interactTarget() {
  if (inside) {
    const f = inside.it.get(inside.floor);
    const lx = self.x / PPM - inside.b.x;
    const ly = self.y / PPM - inside.b.y;
    if (inside.it.onStairs(inside.floor, lx, ly)) {
      const up = inside.floor < inside.it.count - 1;
      return { kind: 'stairs', label: up ? '上楼' : '下楼' };
    }
    if (ly > f.h - 3.2 && Math.abs(lx - f.w / 2) < 5.5) {
      return { kind: 'exit', label: '离开' + inside.b.name };
    }
    return null;
  }
  for (const b of BUILDINGS) {
    if (!INTERIORS[b.id]) continue;
    const dx = self.x - (b.x + b.w / 2) * PPM;
    const dy = self.y - (b.y + b.h) * PPM;
    if (Math.abs(dx) < 3.4 * PPM && dy > 0 && dy < 7 * PPM) {
      return { kind: 'enter', label: '进入' + b.name, b };
    }
  }
  return null;
}

function doInteract() {
  if (self.riding || self.sitting || self.onBus) return;   // 骑车 / 坐着时不进楼
  const t = interactTarget();
  if (!t) return;
  if (t.kind === 'enter') enterInterior(t.b);
  else if (t.kind === 'exit') leaveInterior();
  else if (t.kind === 'stairs') {
    const up = inside.floor < inside.it.count - 1;
    changeFloor(up ? 1 : -1);
  }
}

interactEl.addEventListener('click', doInteract);

/* ---------------- 自行车 / 长椅 ---------------- */

function dirAngle(dir) {
  return dir === 'left' ? Math.PI : dir === 'up' ? -Math.PI / 2 : dir === 'down' ? Math.PI / 2 : 0;
}

/** 身边可以用的物件（自行车 / 长椅） */
function propTarget() {
  if (inside || self.riding || self.sitting || self.onBus) return null;
  const hit = world.nearestProp(self.x, self.y, 34);
  return hit ? hit.p : null;
}

function mountBike(p) {
  closeDialog();
  p.taken = true;
  world.invalidateAt(p.x, p.y);
  self.riding = p;
  self.rideColor = BIKE_COLORS[(p.color || 0) % BIKE_COLORS.length];
  self.rideDist = 0;
  self.x = p.x * PPM;
  self.y = p.y * PPM;
  self.sitting = null;
  // 告诉其他人"这辆车被骑走了"（他们那边这辆车会消失，不能再骑）
  if (p.id) net.send({ t: 'bike', act: 'take', id: p.id });
  pushSystem('骑上了自行车 · F 下车');
}

function dismountBike() {
  const p = self.riding;
  self.riding = null;
  // 在身后放一辆车，别压在自己脚下
  const nx = self.x / PPM;
  const ny = self.y / PPM + 2.4;
  const ang = dirAngle(self.dir);
  if (p && p.id) {
    // 沿用原车的 id：位置一变，所有玩家都能看到并把车骑走
    p.taken = false;
    world.relocateBike(p.id, nx, ny, ang);
    net.send({ t: 'bike', act: 'at', id: p.id, x: nx, y: ny, ang, color: p.color || 0 });
  } else {
    const np = world.addProp({
      kind: 'bike', x: nx, y: ny, ang, hl: 13, hw: 4.5,
      color: p ? p.color || 0 : 0, seed: 0.5,
    });
    if (np && np.id) net.send({ t: 'bike', act: 'at', id: np.id, x: nx, y: ny, ang, color: np.color || 0 });
  }
  pushSystem('把自行车停在这里');
}

function sitDown(p, side = 0) {
  self.sitting = p;
  const ang = p.ang || 0;
  const off = side * 9;
  self.x = p.x * PPM + Math.cos(ang) * off;
  self.y = p.y * PPM + Math.sin(ang) * off + 1;
  self.dir = 'down';
  net.sendMove(self.x, self.y, self.dir, false, 'sit');
  pushSystem('坐下歇会儿 · F 起身');
}

function standUp() {
  if (!self.sitting) return;
  self.sitting = null;
  self.y += 13;
  net.sendMove(self.x, self.y, self.dir, false, '');
}

/* ---------------- 校园巴士 ---------------- */

/** 身边可以上的车（48px 内） */
function busTarget() {
  if (inside || self.onBus) return null;
  return fleet.nearest(self.x, self.y, 48);
}

function boardBus(b) {
  closeDialog();
  if (self.riding) dismountBike();     // 骑来的车先放下
  if (self.sitting) standUp();
  self.onBus = b;
  self.riding = null;
  self.sitting = null;
  pushSystem(`上车 · ${b.route.name}（共 ${b.route.stops.length} 站，每站停 ${DWELL} 秒）`);
}

function alightBus() {
  const b = self.onBus;
  self.onBus = null;
  // 车侧下车，站不下就放到车后
  let x = b.x + Math.cos(b.ang + Math.PI / 2) * 18;
  let y = b.y + Math.sin(b.ang + Math.PI / 2) * 18;
  if (!world.canStand(x, y)) { x = b.x - Math.cos(b.ang) * 22; y = b.y - Math.sin(b.ang) * 22; }
  if (!world.canStand(x, y)) { x = b.x; y = b.y + 16; }
  self.x = x; self.y = y;
  cam.x = x; cam.y = y;
  net.sendMove(x, y, self.dir, false, '');
  pushSystem('下车');
}

/** 最近的 NPC（可对话） */
function npcTarget() {
  if (inside) return null;
  let best = null, bd = 56;
  for (const n of npcs) {
    const d = Math.hypot(n.x - self.x, n.y - self.y);
    if (d < bd) { bd = d; best = n; }
  }
  return best;
}

/** F 键：统一入口 —— 上车 / 骑车 / 坐下 / 对话 / 看物件，全走同一个面板 */
function useProp() {
  if (self.onBus) { alightBus(); return; }
  // 上车优先：骑着车也能一键上公交
  const bus = busTarget();
  if (bus) { boardBus(bus); return; }
  if (self.sitting) { standUp(); return; }
  if (self.riding) { dismountBike(); return; }
  if (inside) return;

  const npc = npcTarget();
  const prop = propTarget();
  const dn = npc ? Math.hypot(npc.x - self.x, npc.y - self.y) : 1e9;
  const dp = prop ? Math.hypot(prop.x * PPM - self.x, prop.y * PPM - self.y) : 1e9;

  if (npc && dn <= dp) {
    // 面朝对方
    self.dir = npc.dir === 'up' ? 'down' : npc.dir === 'down' ? 'up' : npc.dir;
    if (npc.kind === 'sitter' && npc.bench) {
      sitDown(npc.bench, npc.couple ? 0 : 1);
      openNpcDialog(npc, npc.name || NPC_LABEL.sitter);
      return;
    }
    const nlabel = npc.name || NPC_LABEL[npc.kind] || '同学';
    pushSystem(`和${nlabel}说话`);
    openNpcDialog(npc, nlabel);
    return;
  }

  if (!prop) return;
  if (prop.kind === 'bike') { mountBike(prop); return; }
  if (prop.kind === 'bench') {
    if (prop.npc && prop.npcCouple) {
      openInfo('长椅', COUPLE_LINE, { x: prop.x * PPM, y: prop.y * PPM });
      return;
    }
    sitDown(prop, prop.npc ? 1 : 0);
    if (prop.npc) openInfo('长椅', '（同学往旁边挪了挪，给你腾出半个位置）', { x: prop.x * PPM, y: prop.y * PPM });
    return;
  }
  if (prop.kind === 'busstop') {
    const route = world.busRoutes[prop.routeId] || world.busRoutes[0];
    const eta = fleet.etaTo({ route, d: prop.stopD });
    const mins = Math.max(0, Math.round(eta / 60));
    openInfo(`${route.name} · 巴士站`, `${route.name}第 ${prop.stopIndex + 1} 站${route.outAndBack ? '（往返线）' : '（环线）'}。下一班约 ${mins < 1 ? '1 分钟以内' : mins + ' 分钟'}到站。`, { x: prop.x * PPM, y: prop.y * PPM });
    return;
  }
  if (prop.use) { openPropDialog(prop); self.dir = 'down'; }
}

document.getElementById('note-close').addEventListener('click', closeDialog);

function selfPose() {
  return self.sitting ? 'sit' : self.riding ? 'ride' : '';
}

function refreshPrompt() {
  const t = interactTarget();
  const npc = npcTarget();
  const p = propTarget();
  const dn = npc ? Math.hypot(npc.x - self.x, npc.y - self.y) : 1e9;
  const dp = p ? Math.hypot(p.x * PPM - self.x, p.y * PPM - self.y) : 1e9;

  // 主操作：手机互动键和提示条都以它为准
  let pri = null;
  const bus = busTarget();
  if (self.onBus) pri = { key: 'offbus', short: '下车', full: `F · 下车（${self.onBus.route.name}）` };
  else if (bus) pri = { key: 'bus', short: '上车', full: `F · 上车（${bus.route.name}）` };
  else if (self.sitting) pri = { key: 'up', short: '起身', full: 'F · 起身' };
  else if (self.riding) pri = { key: 'off', short: '下车', full: 'F · 下车' };
  else if (npc && dn <= dp) pri = { key: 'talk', short: '对话', full: `F · 和${npc.name || NPC_LABEL[npc.kind] || '同学'}说话` };
  else if (p) {
    if (p.kind === 'bike') pri = { key: 'ride', short: '骑车', full: 'F · 骑这辆车' };
    else if (p.kind === 'bench') pri = { key: 'sit', short: '坐下', full: 'F · 坐下' };
    else pri = { key: 'look', short: '看看', full: 'F · 看看' + objectName(p.kind) };
  } else if (t) {
    const s = t.kind === 'enter' ? '进入' : t.kind === 'exit' ? '离开' : t.label;
    pri = { key: 'door', short: s, full: `E · ${t.label}` };
  }

  // 提示条（桌面）：主操作 + 次要的进楼提示
  const parts = [];
  if (pri) parts.push(pri.full);
  if (t && pri && pri.key !== 'door') parts.push(`E · ${t.label}`);
  const label = parts.join('   ');

  if (label !== lastPrompt) {
    lastPrompt = label;
    // 手机端不显示底部提示条，交给右下角的互动键
    interactEl.hidden = isTouch || !label;
    if (label) interactEl.textContent = label;
    if (isTouch) {
      fabEl.hidden = !pri;
      if (pri) { fabText.textContent = pri.short; fabSub.textContent = '按一下'; }
    }
  }
}

/** 手机端点提示条：优先做 F 的动作 */
function doChipAction() {
  if (self.onBus || self.sitting || self.riding || propTarget() || npcTarget() || busTarget()) useProp();
  else doInteract();
}

/* ---------------- 手机端互动键 ----------------
 * 单独一个圆形大按钮，和摇杆互不干扰：
 *   - 用 pointerdown 立即响应（不等 click，手指按住摇杆时也能触发）；
 *   - 支持多点触控：左手推摇杆、右手按互动可以同时进行；
 *   - 骑车 / 坐着时这里是"下车""起身"。
 */
const isTouch = matchMedia('(pointer: coarse)').matches || new URLSearchParams(location.search).has('touch');
const fabEl = document.getElementById('action-fab');
const fabText = document.getElementById('fab-text');
const fabSub = document.getElementById('fab-sub');

if (isTouch) {
  fabEl.hidden = false;
  document.body.classList.add('touch');
  const fire = (e) => { e.preventDefault(); e.stopPropagation(); doChipAction(); };
  fabEl.addEventListener('pointerdown', fire, { passive: false });
  // 避免长按弹出系统菜单 / 选中文字
  fabEl.addEventListener('contextmenu', (e) => e.preventDefault());
}
interactEl.removeEventListener('click', doInteract);
interactEl.addEventListener('click', doChipAction);

/* ---------------- 聊天 / 行动记录 / 日志检测 ---------------- */
const chatPanel = document.getElementById('chat-panel');
const chatLinesEl = document.getElementById('chat-lines');
const actionLinesEl = document.getElementById('action-lines');
const devLinesEl = document.getElementById('devlog-lines');
const chatInput = document.getElementById('chat-input');
const chatToggle = document.getElementById('chat-toggle');
const badge = chatToggle.querySelector('.badge');
let chatOpen = false;
let unread = 0;
let chatOldestTs = 0;
let chatMoreBusy = false;
let chatNoMore = false;

function fmtTime(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 打开聊天时切到哪一栏（手机上用） */
function setChatPane(name) {
  chatPanel.dataset.pane = name;
  for (const b of document.querySelectorAll('#chat-tabs button')) b.classList.toggle('on', b.dataset.pane === name);
}
setChatPane('broadcast');
document.getElementById('chat-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-pane]');
  if (b) setChatPane(b.dataset.pane);
});

function toggleChat(force) {
  chatOpen = force === undefined ? !chatOpen : force;
  chatPanel.hidden = !chatOpen;
  document.body.classList.toggle('chat-open', chatOpen);
  if (chatOpen) {
    unread = 0; badge.hidden = true;
    chatLinesEl.scrollTop = chatLinesEl.scrollHeight;
    actionLinesEl.scrollTop = actionLinesEl.scrollHeight;
    // 刻意不聚焦输入框：手机上会自动弹键盘挡住半个屏幕
  } else {
    chatInput.blur();
  }
}
chatToggle.addEventListener('click', () => toggleChat());
document.getElementById('chat-close').addEventListener('click', () => toggleChat(false));
document.getElementById('stick-chat').addEventListener('click', () => toggleChat());
chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const text = chatInput.value.trim();
    if (text) {
      if (!net.sendChat(text)) pushSystem('还没连上服务器，稍等一下…');
      chatInput.value = '';
    }
  }
  if (e.key === 'Escape') toggleChat(false);
});
document.getElementById('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (text && net.sendChat(text)) chatInput.value = '';
});

// 划到最上面 → 拉更早的记录
chatLinesEl.addEventListener('scroll', () => {
  if (chatLinesEl.scrollTop > 24 || chatMoreBusy || chatNoMore || !chatOldestTs) return;
  chatMoreBusy = true;
  net.send({ t: 'chat:more', before: chatOldestTs });
});

function bumpBadge() {
  unread++;
  badge.hidden = false;
  badge.textContent = unread > 9 ? '9+' : String(unread);
}

function makeChatLine(line) {
  const div = document.createElement('div');
  div.className = 'line' + (line.sid === mySid ? ' self' : '');
  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = fmtTime(line.ts || Date.now());
  const b = document.createElement('b');
  b.textContent = line.name;
  const span = document.createElement('span');
  span.textContent = '：' + line.text;
  div.append(ts, b, span);
  return div;
}

/** 追加一条玩家消息 */
function appendChatLine(line, silent) {
  const atBottom = chatLinesEl.scrollHeight - chatLinesEl.scrollTop - chatLinesEl.clientHeight < 50;
  chatLinesEl.appendChild(makeChatLine(line));
  while (chatLinesEl.children.length > 300) chatLinesEl.firstChild.remove();
  if (line.ts) chatOldestTs = chatOldestTs ? Math.min(chatOldestTs, line.ts) : line.ts;
  if (!silent && (atBottom || chatOpen)) chatLinesEl.scrollTop = chatLinesEl.scrollHeight;
}

/** 往上补历史，保持当前阅读位置 */
function prependChatLines(lines) {
  if (!lines.length) {
    chatNoMore = true;
    return;
  }
  const before = chatLinesEl.scrollHeight;
  const frag = document.createDocumentFragment();
  for (const l of lines) frag.appendChild(makeChatLine(l));
  chatLinesEl.insertBefore(frag, chatLinesEl.firstChild);
  chatLinesEl.scrollTop = chatLinesEl.scrollHeight - before;
  chatOldestTs = lines[0].ts;
  if (lines.length < 30) chatNoMore = true;
  chatMoreBusy = false;
}

/* ---------------- 行动记录 ---------------- */
/** 记一条行动（传送、坐下、对话……），带时间 */
function logAction(text, dev) {
  if (!actionLinesEl) return;
  const div = document.createElement('div');
  div.className = 'line sys' + (dev ? ' dev' : '');
  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = fmtTime(Date.now());
  div.append(ts, document.createTextNode(text));
  actionLinesEl.appendChild(div);
  while (actionLinesEl.children.length > 400) actionLinesEl.firstChild.remove();
  if (chatOpen) actionLinesEl.scrollTop = actionLinesEl.scrollHeight;
}

/** 开发者：日志检测栏 */
function logDev(text) {
  if (!devMode || !devLinesEl) return;
  const div = document.createElement('div');
  div.className = 'line dev';
  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = fmtTime(Date.now());
  div.append(ts, document.createTextNode(text));
  devLinesEl.appendChild(div);
  while (devLinesEl.children.length > 400) devLinesEl.firstChild.remove();
  if (chatOpen) devLinesEl.scrollTop = devLinesEl.scrollHeight;
}

/**
 * 远端玩家位置平滑。
 * 坐校园巴士的人不再走网络插值：巴士位置由世界时间确定性算出（时钟已校准），
 * 直接用本地的巴士坐标，零延迟、零误差——否则两人会"看似坐同一辆车却前后错开几米"。
 */
function smoothRemotes(dt) {
  for (const r of remotes.values()) {
    if (r.pose && r.pose.startsWith('bus:')) {
      const bus = fleet.buses[Number(r.pose.slice(4))];
      if (bus) { r.x = bus.x; r.y = bus.y - 4; r.moving = false; continue; }
    }
    const k = 1 - Math.exp(-dt * 14);
    r.x = lerp(r.x, r.tx, k);
    r.y = lerp(r.y, r.ty, k);
    if (r.moving) r.animT += dt;
  }
}

/** 系统提示统一进"行动记录" */
function pushSystem(text) { logAction(text); }

function setStatus(s) {
  status = s;
  if (s === 'offline') pushSystem('与服务器断开，正在重连…');
  if (s === 'reconnecting') pushSystem('重新连接中…');
}

/* ---------------- 碰撞 ---------------- */
function canStandAt(x, y) {
  if (inside) {
    return inside.it.canStand(inside.floor, x / PPM - inside.b.x, y / PPM - inside.b.y);
  }
  return world.canStand(x, y);
}

/* ---------------- 主循环 ---------------- */
let last = performance.now();

function update(dt, now) {
  const wt = worldTime();
  fleet.update(wt);

  // 在车上：位置跟着车走，不能自己移动
  if (self.onBus) {
    const b = self.onBus;
    // y 取小一点，让巴士画在人物之后（车挡住腿，头露在车顶）
    self.x = b.x;
    self.y = b.y - 4;
    self.moving = false;
    self.dir = Math.abs(Math.cos(b.ang)) > Math.abs(Math.sin(b.ang))
      ? (Math.cos(b.ang) > 0 ? 'right' : 'left')
      : (Math.sin(b.ang) > 0 ? 'down' : 'up');
    net.sendMove(self.x, self.y, self.dir, false, 'bus:' + fleet.buses.indexOf(b));
    cam.x = lerp(cam.x, self.x, 1 - Math.exp(-dt * 8));
    cam.y = lerp(cam.y, self.y, 1 - Math.exp(-dt * 8));
    smoothRemotes(dt);
    updateNpcs(npcs, dt, wt);
    updateAmbient(dt, now);
    updateDialog(self.x, self.y);
    refreshPrompt();
    return;
  }

  // 坐着的时候一按方向键就起身
  if (self.sitting && (held.size > 0 || joy.active)) standUp();

  let dx = 0, dy = 0;
  if (held.has('up')) dy -= 1;
  if (held.has('down')) dy += 1;
  if (held.has('left')) dx -= 1;
  if (held.has('right')) dx += 1;
  if (joy.active) { dx += joy.x; dy += joy.y; }
  const len = Math.hypot(dx, dy);
  if (len > 1) { dx /= len; dy /= len; }

  const joyMag = Math.hypot(joy.x, joy.y);
  // 两种加速来源：按住 Shift、常驻跑步开关。骑车再快一档。
  // （早前摇杆推满会自动跑，导致手机端"跑步"开关形同虚设，已去掉：速度只由开关决定）
  const sprint = shiftHeld || runLatch;
  const riding = !!self.riding;
  let speed = riding ? 205 : sprint ? 148 : 86;
  if (devSpeed > 1) speed *= devSpeed;
  const moved = len > 0.08;
  self.moving = moved;

  if (moved) {
    const nx = self.x + dx * speed * dt;
    const ny = self.y + dy * speed * dt;
    if (devSpeed > 1) {
      // 开发者飞速：无视障碍
      self.x = nx; self.y = ny;
    } else {
      const stuck = !canStandAt(self.x, self.y);
      if (stuck || canStandAt(nx, self.y)) self.x = nx;
      if (stuck || canStandAt(self.x, ny)) self.y = ny;
    }
    if (Math.abs(dx) > Math.abs(dy)) self.dir = dx > 0 ? 'right' : 'left';
    else self.dir = dy > 0 ? 'down' : 'up';
    if (riding) self.rideDist += speed * dt;
    self.animT += dt * (riding ? 2.2 : sprint ? 1.5 : 1);
  } else {
    self.animT = 0;
  }

  if (!inside) {
    self.x = clamp(self.x, 60, WORLD_W - 60);
    self.y = clamp(self.y, 60, WORLD_H - 60);
  }

  net.sendMove(self.x, self.y, self.dir, self.moving, selfPose());

  cam.x = lerp(cam.x, self.x, 1 - Math.exp(-dt * 8));
  cam.y = lerp(cam.y, self.y, 1 - Math.exp(-dt * 8));

  smoothRemotes(dt);
  if (self.bubble && now > self.bubble.until) self.bubble = null;
  for (const r of remotes.values()) if (r.bubble && now > r.bubble.until) r.bubble = null;

  updateNpcs(npcs, dt, wt);
  updateAmbient(dt, now);
  updateDialog(self.x, self.y);
  refreshPrompt();
}

function frameIndex(animT, moving) {
  if (!moving) return 0;
  return 1 + (Math.floor(animT * 7) % 2);
}

/* ---------------- 氛围：落叶 + NPC 闲聊 ---------------- */
const leaves = [];
let chatterAt = 0;

function spawnLeaf(initial) {
  const ang = Math.random() * Math.PI * 2;
  const rad = initial ? Math.random() * 320 : 300 + Math.random() * 120;
  return {
    x: self.x + Math.cos(ang) * rad,
    y: self.y + Math.sin(ang) * rad - (initial ? 0 : 120),
    vy: 12 + Math.random() * 18,
    phase: Math.random() * 6.28,
    spin: (Math.random() - 0.5) * 2.4,
    rot: Math.random() * 6.28,
    c: ['#d98b3a', '#c96a3a', '#e0b84a', '#b5703a'][Math.floor(Math.random() * 4)],
  };
}
for (let i = 0; i < 46; i++) leaves.push(spawnLeaf(true));

function updateAmbient(dt, now) {
  const wind = 9 + Math.sin(now / 3800) * 7;
  for (const l of leaves) {
    l.phase += dt * 1.8;
    l.x += (wind + Math.sin(l.phase) * 14) * dt;
    l.y += (l.vy + Math.cos(l.phase) * 6) * dt;
    l.rot += l.spin * dt;
    if (Math.hypot(l.x - self.x, l.y - self.y) > 460) {
      Object.assign(l, spawnLeaf(false));
    }
  }
  // NPC 自言自语
  if (now > chatterAt) {
    chatterAt = now + 4800 + Math.random() * 3200;
    const cand = npcs.filter((n) => !n.chatter && Math.hypot(n.x - self.x, n.y - self.y) < 170);
    if (cand.length) {
      const n = cand[Math.floor(Math.random() * cand.length)];
      const lines = CHATTER[n.kind];
      if (lines) n.chatter = { text: lines[Math.floor(Math.random() * lines.length)], until: now + 4200 };
    }
  }
  for (const n of npcs) if (n.chatter && now > n.chatter.until) n.chatter = null;
}

function drawLeaves(ctx) {
  for (const l of leaves) {
    ctx.save();
    ctx.translate(l.x, l.y);
    ctx.rotate(l.rot);
    ctx.fillStyle = l.c;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(-2, -1.3, 4, 2.6);
    ctx.restore();
  }
  ctx.globalAlpha = 1;
}

/** 画一辆校园巴士 */
function drawBus(c, b) {
  const col = b.route.color;
  c.save();
  c.translate(b.x, b.y);
  c.rotate(b.ang);
  // 影子
  c.fillStyle = 'rgba(24,34,28,.26)';
  c.fillRect(-21, -2, 43, 16);
  // 车身（约 8m 长，和人物比例看着舒服）
  c.fillStyle = col;
  c.fillRect(-20, -11, 40, 14);
  // 车顶亮面
  c.fillStyle = shadeBus(col, 28);
  c.fillRect(-20, -11, 40, 4);
  // 侧窗
  c.fillStyle = '#cfe3f2';
  for (let i = 0; i < 5; i++) c.fillRect(-16 + i * 7.4, -7, 5.6, 4.6);
  // 前挡风 + 后窗
  c.fillStyle = '#e6f2fa';
  c.fillRect(16.5, -7.5, 3.6, 5.4);
  c.fillStyle = 'rgba(200,225,240,.85)';
  c.fillRect(-20, -7.5, 2.6, 5);
  // 车轮
  c.fillStyle = '#24292f';
  c.fillRect(-14, 2.5, 6.5, 3.2);
  c.fillRect(7, 2.5, 6.5, 3.2);
  // 车头灯
  c.fillStyle = 'rgba(255,244,200,.92)';
  c.fillRect(19, -5, 1.8, 2.6);
  // 车牌位置的小色块
  c.fillStyle = 'rgba(255,255,255,.75)';
  c.fillRect(16.5, -1.5, 3.6, 2);
  c.restore();
}

function shadeBus(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.max(0, Math.min(255, (n >> 16) + amt));
  const g = Math.max(0, Math.min(255, ((n >> 8) & 255) + amt));
  const b2 = Math.max(0, Math.min(255, (n & 255) + amt));
  return `rgb(${r},${g},${b2})`;
}

/** 画一个 NPC（含收车大爷的三轮车斗） */
function drawNpc(c, n) {
  const sit = n.pose === 'sit';
  if (n.cart) {
    drawBike(c, n.x, n.y - 2, n.dir, (n.animT * 2.2) % 6.28, '#7d6a4a');
    c.fillStyle = 'rgba(30,45,35,.20)';
    c.fillRect(n.x - 8, n.y - 1, 20, 5);
    c.fillStyle = '#8a7550';
    c.fillRect(n.x + 6, n.y - 12, 13, 10);
    c.fillStyle = '#a58d63';
    c.fillRect(n.x + 6, n.y - 12, 13, 2);
  }
  const frame = sit ? 0 : (n.moving ? 1 + (Math.floor(n.animT * 5) % 2) : 0);
  const spr = getSprite(n.dir, frame, n.look, sit ? 'sit' : 'stand');
  const dy = sit ? 1 : n.cart ? -5 : 0;
  c.drawImage(spr, Math.round(n.x - SPRITE_W / 2), Math.round(n.y - SPRITE_H + 2 + dy));
}

function draw(now) {
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = '#3f4a3a';
  ctx.fillRect(0, 0, W, H);

  world.draw(ctx, cam, W, H, now);

  const zoom = cam.zoom;
  const sx = cam.x - W / 2 / zoom;
  const sy = cam.y - H / 2 / zoom;

  ctx.save();
  ctx.scale(zoom, zoom);
  ctx.translate(-sx, -sy);

  // 巴士线路（放大后才显示）
  if (!inside && zoom >= 1.3) {
    ctx.lineWidth = 2.2;
    ctx.setLineDash([8, 7]);
    ctx.lineCap = 'round';
    for (const r of world.busRoutes) {
      ctx.globalAlpha = 0.5;
      ctx.strokeStyle = r.color;
      ctx.beginPath();
      ctx.moveTo(r.pts[0][0] * PPM, r.pts[0][1] * PPM);
      for (let i = 1; i < r.pts.length; i++) ctx.lineTo(r.pts[i][0] * PPM, r.pts[i][1] * PPM);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
  }

  // 室内平面覆盖在建筑之上
  if (inside) inside.it.draw(ctx, inside.floor, now);

  const ents = [];
  if (!inside) {
    const pad = 48;
    const vx0 = sx - pad, vy0 = sy - pad, vx1 = sx + W / zoom + pad, vy1 = sy + H / zoom + pad;
    for (const t of world.treesIn(vx0, vy0, vx1, vy1)) {
      ents.push({ y: t.y * PPM, tree: t });
    }
    // 高物件（二校门、横幅、告示牌）与树/角色一起按 Y 排序：
    // 树冠 taller 时不再永远盖住门和招牌，前后关系由脚底 Y 决定
    for (const g of world.gates) {
      const gx = g.x * PPM, gy = (g.y + g.h) * PPM;
      if (gx < vx0 - 60 || gx > vx1 + 60 || gy < vy0 - 90 || gy > vy1 + 60) continue;
      ents.push({ y: gy, gate: g });
    }
    for (const p of world.propsIn(vx0, vy0, vx1, vy1, ['banner', 'board'])) {
      ents.push({ y: p.y * PPM, prop: p });
    }
    for (const n of npcs) {
      if (n.x < sx - 60 || n.x > sx + W / zoom + 60 || n.y < sy - 80 || n.y > sy + H / zoom + 80) continue;
      ents.push({ y: n.y, npc: n });
    }
    for (const b of fleet.buses) {
      if (b.x < sx - 80 || b.x > sx + W / zoom + 80 || b.y < sy - 80 || b.y > sy + H / zoom + 80) continue;
      ents.push({ y: b.y, bus: b });
    }
  }
  for (const r of remotes.values()) {
    if ((r.place || 'thu') !== self.place) continue;
    ents.push({ y: r.y, e: r });
  }
  ents.push({ y: self.y, e: self });
  ents.sort((a, b) => a.y - b.y);

  for (const it of ents) {
    if (it.tree) {
      const t = it.tree;
      // 角色位于树冠垂直投影内时虚化冠层，露出人物（树根碰撞不变）
      const tx = t.x * PPM, ty = t.y * PPM;
      const R = 14 * t.s, trunkH = 18 * t.s;
      const crownCy = ty - trunkH - R * 0.42;
      const covered = Math.abs(self.x - tx) < R * 1.15
        && self.y > crownCy - R * 1.1
        && self.y < ty + R * 0.35;
      world.drawTree(ctx, t, covered ? 0.42 : 1);
      continue;
    }
    if (it.gate) {
      // 人物穿过门洞 / 站在门后时，门身略微虚化遮挡（碰撞箱仍在 collision 栅格）
      const gx = (it.gate.x + it.gate.w / 2) * PPM, half = it.gate.w * PPM / 2;
      const near = Math.abs(self.x - gx) < half + 18 && Math.abs(self.y - it.y) < 46;
      world.drawGate(ctx, it.gate, (self.y <= it.y + 4 && near) ? 0.62 : 1);
      continue;
    }
    if (it.prop) { world.drawProp(ctx, it.prop); continue; }
    if (it.npc) { drawNpc(ctx, it.npc); continue; }
    if (it.bus) { drawBus(ctx, it.bus); continue; }
    const e = it.e;
    const pose = e === self ? selfPose() : (e.pose || '');
    const isRide = pose === 'ride';
    if (isRide) {
      const color = e === self ? self.rideColor : (e.rideColor || BIKE_COLORS[1]);
      drawBike(ctx, e.x, e.y - 2, e.dir, (e.rideDist || 0) / 5, color);
    }
    const frame = isRide
      ? 1 + (Math.floor(e.animT * 6) % 2)
      : pose === 'sit' ? 0 : frameIndex(e.animT, e.moving);
    const spr = getSprite(e.dir, frame, e.look, pose === 'sit' ? 'sit' : isRide ? 'ride' : 'stand');
    const dyOff = isRide ? -7 : pose === 'sit' ? 1 : 0;
    ctx.drawImage(spr, Math.round(e.x - SPRITE_W / 2), Math.round(e.y - SPRITE_H + 2 + dyOff));
  }

  // 走到建筑后方时，把 2 层以上半透明重画在角色之上 —— 能看到主角，但楼体仍可辨
  if (!inside) {
    for (const b of BUILDINGS) {
      if (b.hidden || b.area < 120) continue;
      const bx0 = b.x * PPM, bx1 = (b.x + b.w) * PPM;
      const by0 = b.y * PPM, by1 = (b.y + b.h) * PPM;
      if (bx1 < sx - 20 || bx0 > sx + W / zoom + 20) continue;
      if (by1 < sy - 100 || by0 > sy + H / zoom + 100) continue;
      if (self.x < bx0 - 8 || self.x > bx1 + 8) continue;   // 站在楼的横向投影内
      // 角色位于楼北侧、且屋顶（最多抬高 48px）能盖住其头部时虚化
      if (self.y > by0 + 10 || by0 - self.y > 70) continue;
      ctx.save();
      ctx.globalAlpha = 0.38;
      world.drawBuilding(ctx, b, true);
      ctx.restore();
    }
  }
  drawLeaves(ctx);
  ctx.restore();

  drawOverlays(sx, sy, zoom, now);
  drawEditOverlay(ctx, sx, sy, zoom);
}

function worldToScreen(wx, wy, sx, sy, zoom) {
  return [(wx - sx) * zoom, (wy - sy) * zoom];
}

function roundRectPath(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

function drawOverlays(sx, sy, zoom, now) {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // 地名（室内不显示室外地名）
  if (!inside) {
    const levels = zoom > 2.6 ? 3 : zoom > 1.9 ? 2 : 1;
    for (const lb of MAP.labels) {
      if (lb.level > levels) continue;
      const [px, py] = worldToScreen(lb.x * PPM, lb.y * PPM, sx, sy, zoom);
      if (px < -120 || py < -40 || px > W + 120 || py > H + 40) continue;
      const size = lb.size;
      ctx.font = `600 ${size}px ui-monospace, "Noto Sans Mono CJK SC", monospace`;
      const tw = ctx.measureText(lb.text).width;
      ctx.fillStyle = 'rgba(251,246,233,.72)';
      roundRectPath(ctx, px - tw / 2 - 4, py - size / 2 - 3, tw + 8, size + 6, 3);
      ctx.fill();
      ctx.fillStyle = lb.level === 1 ? 'rgba(47,42,34,.92)' : 'rgba(75,68,56,.8)';
      ctx.fillText(lb.text, px, py + 0.5);
    }

    // 建筑名浮标：走近时在屋顶上方浮现
    const NEAR = 270;
    const shown = [];
    for (const nb of NAMED_BUILDINGS) {
      const d = Math.hypot(nb.x - self.x, nb.y - self.y);
      if (d > NEAR) continue;
      shown.push({ nb, d });
    }
    shown.sort((a, b) => b.d - a.d);
    for (const { nb, d } of shown) {
      const a = Math.min(1, (NEAR - d) / 80);
      const [px, py] = worldToScreen(nb.x, nb.y - nb.lift - 12, sx, sy, zoom);
      if (px < -180 || px > W + 180 || py < -60 || py > H + 60) continue;
      const raw = nb.b.name;
      const text = raw.length > 14 ? raw.slice(0, 14) + '…' : raw;
      ctx.font = '600 12px ui-monospace, "Noto Sans Mono CJK SC", monospace';
      const tw = ctx.measureText(text).width;
      const bw = tw + 16, bh = 19;
      const bx = Math.max(bw / 2 + 4, Math.min(W - bw / 2 - 4, px));
      ctx.globalAlpha = a;
      // 悬空胶囊
      ctx.fillStyle = 'rgba(35,32,26,.82)';
      roundRectPath(ctx, bx - bw / 2, py - bh, bw, bh, 9);
      ctx.fill();
      // 指向屋顶的小尖角
      ctx.beginPath();
      ctx.moveTo(px - 4, py);
      ctx.lineTo(px + 4, py);
      ctx.lineTo(px, py + 5);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#fbf6e9';
      ctx.fillText(text, bx, py - bh / 2 + 0.5);
      ctx.globalAlpha = 1;
    }
  }

  // NPC 名牌：只给最近的几个人显示，避免刷屏
  const near = [];
  for (const n of npcs) {
    const d = Math.hypot(n.x - self.x, n.y - self.y);
    if (d < 110) near.push({ n, d });
  }
  near.sort((a, b) => a.d - b.d);
  for (const { n, d } of near.slice(0, 3)) {
    const [nx, ny] = worldToScreen(n.x, n.y - SPRITE_H + 2, sx, sy, zoom);
    if (nx < -60 || nx > W + 60 || ny < -40 || ny > H + 40) continue;
    const label = n.name || NPC_LABEL[n.kind] || '同学';
    ctx.font = '500 10px ui-monospace, "Noto Sans Mono CJK SC", monospace';
    const lw = ctx.measureText(label).width;
    ctx.globalAlpha = Math.min(0.8, (110 - d) / 60);
    ctx.fillStyle = 'rgba(40,36,30,.45)';
    roundRectPath(ctx, nx - lw / 2 - 4, ny - 8, lw + 8, 15, 3);
    ctx.fill();
    ctx.fillStyle = '#f7f2e4';
    ctx.fillText(label, nx, ny - 0.5);
    ctx.globalAlpha = 1;
  }

  // NPC 自言自语气泡
  for (const n of npcs) {
    if (!n.chatter) continue;
    const d = Math.hypot(n.x - self.x, n.y - self.y);
    if (d > 230) continue;
    const [bx2, by2] = worldToScreen(n.x, n.y - SPRITE_H + 2, sx, sy, zoom);
    if (bx2 < -140 || bx2 > W + 140 || by2 < -60 || by2 > H + 40) continue;
    const text = n.chatter.text;
    ctx.font = '500 11px ui-monospace, "Noto Sans Mono CJK SC", monospace';
    const tw = ctx.measureText(text).width;
    const bw = tw + 14, bh = 21;
    const bxL = Math.max(bw / 2 + 4, Math.min(W - bw / 2 - 4, bx2));
    const byT = by2 - 26;
    ctx.fillStyle = 'rgba(255,252,244,.95)';
    roundRectPath(ctx, bxL - bw / 2, byT - bh, bw, bh, 6);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(bxL - 4, byT - 1);
    ctx.lineTo(bxL, byT + 4);
    ctx.lineTo(bxL + 4, byT - 1);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#2f2a22';
    ctx.fillText(text, bxL, byT - bh / 2 + 0.5);
  }

  const all = [];
  for (const r of remotes.values()) if ((r.place || 'thu') === self.place) all.push(r);
  all.push(self);
  for (const p of all) {
    const isSelf = p === self;
    const [px, py] = worldToScreen(p.x, p.y - SPRITE_H + 2, sx, sy, zoom);
    if (px < -160 || px > W + 160 || py < -120 || py > H + 60) continue;

    const label = isSelf ? (p.name || '我') + '（你）' : p.name;
    ctx.font = '600 11px ui-monospace, "Noto Sans Mono CJK SC", monospace';
    const tw = ctx.measureText(label).width;
    const tagX = Math.max(tw / 2 + 5, Math.min(W - tw / 2 - 5, px));
    ctx.fillStyle = isSelf ? 'rgba(184,68,47,.9)' : 'rgba(38,34,28,.72)';
    roundRectPath(ctx, tagX - tw / 2 - 5, py - 16, tw + 10, 15, 4);
    ctx.fill();
    ctx.fillStyle = '#fdf8ec';
    ctx.fillText(label, tagX, py - 8);

    if (p.bubble) {
      ctx.font = '500 12px ui-monospace, "Noto Sans Mono CJK SC", monospace';
      const maxW = 220;
      let text = p.bubble.text;
      if (ctx.measureText(text).width > maxW - 18) {
        while (text.length > 1 && ctx.measureText(text + '…').width > maxW - 18) text = text.slice(0, -1);
        text += '…';
      }
      const bw = Math.min(maxW, ctx.measureText(text).width + 18);
      const bh = 24;
      const by = py - 16 - bh - 6;
      const bx = Math.max(bw / 2 + 6, Math.min(W - bw / 2 - 6, px));
      ctx.fillStyle = 'rgba(255,252,244,.97)';
      ctx.strokeStyle = 'rgba(58,51,39,.75)';
      ctx.lineWidth = 1.5;
      roundRectPath(ctx, bx - bw / 2, by, bw, bh, 6);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(px - 4, by + bh);
      ctx.lineTo(px, by + bh + 5);
      ctx.lineTo(px + 4, by + bh);
      ctx.closePath();
      ctx.fillStyle = 'rgba(255,252,244,.97)';
      ctx.fill();
      ctx.fillStyle = '#2f2a22';
      ctx.fillText(text, bx, by + bh / 2 + 0.5);
    }
  }
  ctx.textAlign = 'left';
}

/* ---------------- 小地图 ---------------- */
const mmCanvas = document.getElementById('minimap');
const mmCtx = mmCanvas.getContext('2d');
/* ---------------- 小地图：只显示自己周围一块，不画整张图 ---------------- */
const MM_W_M = 620;            // 小地图横向覆盖的实地宽度（米）

/** 底图复用缩略图那张（760×543），两边用的都是同一份像素 */
function mapBase() {
  if (!picker.base) picker.base = buildAtlas(picker.canvas.width, picker.canvas.height);
  return picker.base;
}

function buildMinimapBase() { mapBase(); }

function drawMinimap() {
  const base = mapBase();
  const w = mmCanvas.width, h = mmCanvas.height;
  const ax = base.width / (WORLD_W / PPM);     // 底图：像素/米
  const ay = base.height / (WORLD_H / PPM);
  const z = w / (MM_W_M * ax);                 // 底图 → 小地图 的放大倍率
  const shM = h / (z * ay);                    // 纵向覆盖多少米
  const cxM = self.x / PPM, cyM = self.y / PPM;
  const sx = (cxM - MM_W_M / 2) * ax;
  const sy = (cyM - shM / 2) * ay;

  mmCtx.setTransform(1, 0, 0, 1, 0, 0);
  mmCtx.imageSmoothingEnabled = false;
  mmCtx.fillStyle = '#7fb96b';
  mmCtx.fillRect(0, 0, w, h);
  mmCtx.setTransform(z, 0, 0, z, -sx * z, -sy * z);
  mmCtx.drawImage(base, 0, 0);
  mmCtx.setTransform(1, 0, 0, 1, 0, 0);
  mmCtx.imageSmoothingEnabled = false;

  const MX = (xm) => (xm * ax - sx) * z;
  const MY = (ym) => (ym * ay - sy) * z;
  const inView = (x, y, pad) => x > -pad && y > -pad && x < w + pad && y < h + pad;

  // 当前屏幕范围
  const vw = (W / cam.zoom) / PPM * ax * z, vh = (H / cam.zoom) / PPM * ay * z;
  mmCtx.strokeStyle = 'rgba(47,42,34,.45)';
  mmCtx.lineWidth = 1;
  mmCtx.strokeRect(MX(cam.x / PPM) - vw / 2, MY(cam.y / PPM) - vh / 2, vw, vh);

  // 传送点：统一色，按等级分大小
  for (const s of SPOTS) {
    const x = MX(s.x), y = MY(s.y);
    if (!inView(x, y, 6)) continue;
    const r = [3.8, 3.1, 2.4, 1.9][spotTier(s)];
    mmCtx.beginPath(); mmCtx.arc(x, y, r, 0, 7);
    mmCtx.fillStyle = SPOT_COLOR; mmCtx.fill();
    mmCtx.strokeStyle = 'rgba(253,248,236,.92)'; mmCtx.lineWidth = 1; mmCtx.stroke();
  }

  // 巴士：线路、站点、车辆
  if (world.busRoutes && world.busRoutes.length) {
    mmCtx.lineWidth = 1.6;
    mmCtx.globalAlpha = 0.5;
    for (const r of world.busRoutes) {
      mmCtx.strokeStyle = r.color;
      mmCtx.beginPath();
      mmCtx.moveTo(MX(r.pts[0][0]), MY(r.pts[0][1]));
      for (let i = 1; i < r.pts.length; i++) mmCtx.lineTo(MX(r.pts[i][0]), MY(r.pts[i][1]));
      mmCtx.stroke();
    }
    mmCtx.globalAlpha = 1;
    for (const r of world.busRoutes) {
      mmCtx.strokeStyle = r.color;
      mmCtx.lineWidth = 1;
      mmCtx.fillStyle = '#fff';
      for (const st of r.stops) {
        const x = MX(st.x), y = MY(st.y);
        if (!inView(x, y, 4)) continue;
        mmCtx.fillRect(x - 1.7, y - 1.7, 3.4, 3.4);
        mmCtx.strokeRect(x - 1.7, y - 1.7, 3.4, 3.4);
      }
    }
    for (const b of fleet.buses) {
      const x = MX(b.x / PPM), y = MY(b.y / PPM);
      if (!inView(x, y, 6)) continue;
      mmCtx.beginPath(); mmCtx.arc(x, y, 3, 0, 7);
      mmCtx.fillStyle = b.route.color; mmCtx.fill();
      mmCtx.strokeStyle = '#fff'; mmCtx.lineWidth = 1.2; mmCtx.stroke();
    }
  }

  // 其他玩家：统一的蓝点，昵称浮在上方
  const others = [...remotes.values()].filter((r) => (r.place || 'thu') === self.place);
  others.sort((a, b) => Math.hypot(a.x - self.x, a.y - self.y) - Math.hypot(b.x - self.x, b.y - self.y));
  const taken = [];
  const free = (r) => !taken.some((q) => !(r.x > q.x + q.w + 1 || r.x + r.w + 1 < q.x || r.y > q.y + q.h + 1 || r.y + r.h + 1 < q.y));

  // 自己（先画：其余玩家的昵称要给它让位）
  const mx = MX(cxM), my = MY(cyM);
  mmCtx.beginPath(); mmCtx.arc(mx, my, 6, 0, 7);
  mmCtx.strokeStyle = 'rgba(47,111,168,.45)'; mmCtx.lineWidth = 1.2; mmCtx.stroke();
  mmCtx.beginPath(); mmCtx.arc(mx, my, 3, 0, 7);
  mmCtx.fillStyle = PLAYER_COLOR; mmCtx.fill();
  mmCtx.strokeStyle = '#fdf8ec'; mmCtx.lineWidth = 2; mmCtx.stroke();
  taken.push(drawPlate(mmCtx, (self.name || '我').slice(0, 6), mx, my - 2, {
    size: 7, gap: 2, pad: 5, bg: 'rgba(47,111,168,.95)', color: '#fff',
  }));

  for (const p of others.slice(0, 10)) {
    const x = MX(p.x / PPM), y = MY(p.y / PPM);
    if (!inView(x, y, 10)) continue;
    mmCtx.beginPath(); mmCtx.arc(x, y, 3, 0, 7);
    mmCtx.fillStyle = PLAYER_COLOR; mmCtx.fill();
    mmCtx.strokeStyle = '#fdf8ec'; mmCtx.lineWidth = 1.4; mmCtx.stroke();
    // 小地图太小，昵称放不下就不画（点仍然保留）
    const name = (p.name || '玩家').slice(0, 6);
    const opt = { size: 7, gap: 2, pad: 5, bg: 'rgba(38,58,88,.9)', color: '#f2f7fc' };
    const rect = plateRect(mmCtx, name, x, y - 2, opt);
    if (!free(rect)) continue;
    taken.push(drawPlate(mmCtx, name, x, y - 2, opt));
  }

}

const mmBlock = document.getElementById('mm-block');
const mmTime = document.getElementById('mm-time');
document.getElementById('btn-run').addEventListener('click', toggleRun);
updateRunBtn();

/* ---------------- 设置 ---------------- */
const settingsPanel = document.getElementById('settings-panel');

function applyQuality(q) {
  quality = q;
  try { localStorage.setItem('thu-quality', q); } catch {}
  world.setDetail(q === 'low' ? 0 : q === 'mid' ? 1 : 2);
  resize(true);
  for (const b of document.querySelectorAll('#quality-seg button')) b.classList.toggle('on', b.dataset.q === q);
  try { drawMinimap(); } catch {}
}

const minimapWrap = document.getElementById('minimap-wrap');
document.getElementById('btn-settings').addEventListener('click', () => {
  settingsPanel.hidden = !settingsPanel.hidden;
  minimapWrap.style.visibility = settingsPanel.hidden ? '' : 'hidden';
});
document.getElementById('settings-close').addEventListener('click', () => {
  settingsPanel.hidden = true;
  minimapWrap.style.visibility = '';
});

// 设置分页：显示 / 操作 / 已有功能 / 更新日志
const setTabs = document.getElementById('set-tabs');
setTabs.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-tab]');
  if (!btn) return;
  for (const b of setTabs.querySelectorAll('button')) b.classList.toggle('on', b === btn);
  for (const sec of settingsPanel.querySelectorAll('[data-panel]')) {
    sec.hidden = sec.dataset.panel !== btn.dataset.tab;
  }
  settingsPanel.querySelector('.set-body').scrollTop = 0;
});
for (const b of document.querySelectorAll('#quality-seg button')) {
  b.addEventListener('click', () => applyQuality(b.dataset.q));
}
world.setDetail(quality === 'low' ? 0 : quality === 'mid' ? 1 : 2);
for (const b of document.querySelectorAll('#quality-seg button')) b.classList.toggle('on', b.dataset.q === quality);

function updateMinimapHead() {
  const bk = blockOf(self.x / PPM, self.y / PPM);
  mmBlock.textContent = inside ? inside.b.name + ' · ' + blockLabel(bk.i, bk.j) : blockLabel(bk.i, bk.j);
  const d = new Date();
  mmTime.textContent = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

// 小地图整块都能点开地图（原来只有画布区域可点）
minimapWrap.addEventListener('click', () => openPicker('teleport'));

/* ---------------- 开发者模式 ---------------- */
let devMode = false;      // 本次会话是否开发者
let devAsked = false;     // 是否已经问过一次（口令只生效一次）
let devSpeed = 1;         // 飞速倍率，1 = 关闭
const SPEED_STEPS = [1, 2, 4, 8];

/** 开发者模式顶部彩虹提示：每个字一个颜色，夸张字体，字号克制不挡视线 */
function showDevBanner() {
  if (document.getElementById('dev-banner')) return;
  const TEXT = '！！！꧁꫞已进入☬开发者模式꫞꧂！！！';
  const COLORS = ['#ff3b30', '#ff9500', '#ffd60a', '#34c759', '#32d4e0', '#4aa8ff', '#7b61ff', '#ff4fa3'];
  const el = document.createElement('div');
  el.id = 'dev-banner';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = Array.from(TEXT).map((ch, i) =>
    `<span style="color:${COLORS[i % COLORS.length]};animation-delay:${i * 55}ms">${ch === ' ' ? '&nbsp;' : ch}</span>`
  ).join('');
  document.body.appendChild(el);
}

function enableDev() {
  document.body.classList.add('dev');
  chatPanel.classList.add('dev');
  showDevBanner();
  const tabFeat = document.getElementById('tab-feat');
  if (tabFeat) tabFeat.hidden = false;
  const devTab = document.querySelector('#chat-tabs button[data-pane="devlog"]');
  if (devTab) devTab.hidden = false;
  if (devLinesEl && devLinesEl.parentElement) devLinesEl.parentElement.hidden = false;
  setChatPane('broadcast');
  document.getElementById('btn-speed').hidden = false;
  enableEditor();
  const brand = document.querySelector('.brand-online');
  if (brand) { brand.style.cursor = 'pointer'; brand.title = '点击查看在线玩家'; }
  logDev(`开发者模式已开启 · ${self.name}`);
  pushSystem('（开发者）模式已开启');
}

// 点击左上角在线人数 → 玩家列表
document.getElementById('brand').addEventListener('click', (e) => {
  if (!devMode) return;
  if (!e.target.closest('.brand-online')) return;
  openOnlineList();
});
document.getElementById('online-close').addEventListener('click', () => {
  document.getElementById('online-panel').hidden = true;
});

function openOnlineList() {
  const list = document.getElementById('online-list');
  const sub = document.getElementById('online-sub');
  const rows = [{ name: `${self.name}（我）`, x: self.x, y: self.y, me: true }];
  for (const r of remotes.values()) rows.push({ name: r.name || '玩家', x: r.x, y: r.y });
  rows.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  sub.textContent = `${rows.length} 人在校`;
  list.innerHTML = '';
  for (const row of rows) {
    const bk = blockOf(row.x / PPM, row.y / PPM);
    const li = document.createElement('li');
    li.className = 'online-row' + (row.me ? ' me' : '');
    const b = document.createElement('b');
    b.textContent = row.name;
    const i = document.createElement('i');
    i.textContent = blockLabel(bk.i, bk.j);
    li.append(b, i);
    if (!row.me) {
      const btn = document.createElement('button');
      btn.textContent = '传送';
      btn.addEventListener('click', () => {
        self.x = row.x; self.y = row.y;
        cam.x = row.x; cam.y = row.y;
        net.teleport(row.x, row.y);
        pushSystem(`（开发者）传送到 ${row.name}`);
        document.getElementById('online-panel').hidden = true;
      });
      li.appendChild(btn);
    }
    list.appendChild(li);
  }
  document.getElementById('online-panel').hidden = false;
}

// 飞速模式
document.getElementById('btn-speed').addEventListener('click', () => {
  const i = SPEED_STEPS.indexOf(devSpeed);
  devSpeed = SPEED_STEPS[(i + 1) % SPEED_STEPS.length];
  const btn = document.getElementById('btn-speed');
  btn.textContent = `飞速 ${devSpeed}x`;
  btn.classList.toggle('on', devSpeed > 1);
  pushSystem(devSpeed > 1 ? `飞速模式 ${devSpeed} 倍速（无视障碍）` : '飞速模式已关闭');
});

/* ---------------- 启动 ---------------- */
resize();
buildMinimapBase();

let mmTick = 0;
function loop(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  if (loginEl.hidden && picker.el.hidden && (status === 'online' || status === 'connecting' || status === 'reconnecting')) {
    update(dt, now);
  } else {
    cam.x = lerp(cam.x, self.x, 0.05);
    cam.y = lerp(cam.y, self.y, 0.05);
  }
  draw(now);
  if (++mmTick % 6 === 0) { drawMinimap(); updateMinimapHead(); }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

const origOnWelcome = net.h.onWelcome;
net.h.onWelcome = (m) => {
  mySid = m.sid;
  if (m.players) for (const p of m.players) { const r = remotes.get(p.sid); if (r) r.place = p.place || 'thu'; }
  origOnWelcome(m);
};

window.__thu = { self, remotes, cam, net, world, getSprite, SPRITE_W, SPRITE_H, MAP, PPM, SPOTS, INTERIORS,
  get inside() { return inside; }, enterInterior, leaveInterior, changeFloor, doInteract, openPicker, BUILDINGS,
  bikeSpots, getToggles: () => ({ runLatch, shiftHeld }), toggleRun,
  useProp, propTarget, get quality() { return quality; }, applyQuality, NAMED_BUILDINGS, npcs, useProp, npcTarget, leaves, picker, drawPicker, MAJOR_BUILDINGS, fleet, BLOCK_M, BLOCKS_X, BLOCKS_Y,
  get sceneDoc() { return sceneDoc(); }, get sceneFromFile() { return sceneFromFile(); }, get sceneFile() { return sceneFile(); }, get SCENE_HASH() { return SCENE_HASH; }, refreshSceneHash };
