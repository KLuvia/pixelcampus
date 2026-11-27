/**
 * 场景 NPC：只在本地跑（不联网同步）。
 * 目前 10 类：学生 / 教师 / 情侣 / 夜跑的人 / 收车大爷 / 长椅上的学生 /
 *            告示牌前的老师 / 保洁 / 保安 / 发传单的社团同学
 */
import { MAP, PPM, BUILDINGS, mulberry32 } from './world.js';

const HAIR = 8, SHIRT = 10, PANTS = 6, SKIN = 4;

/** 世界时钟：从固定纪元起算的秒数，所有客户端一致 */
export const WORLD_EPOCH = Date.UTC(2026, 0, 1, 0, 0, 0);

/**
 * 本地时钟与服务端的偏差（毫秒）。
 * NPC 和校园巴士的位置完全由世界时间决定，若两台设备系统时钟差几秒，
 * 巴士就会差出几十米（220px/s × 几秒），看起来"坐了同一辆车却前后错开一大块"。
 * 加入房间时用服务端 tick 校准，之后定期对齐。
 */
let timeOffset = 0;
export function setTimeOffset(ms) {
  if (Number.isFinite(ms) && Math.abs(ms) < 3600e3) timeOffset = ms;
}
export function getTimeOffset() { return timeOffset; }
/** 校准后的"现在"（毫秒时间戳） */
export function serverNow() { return Date.now() + timeOffset; }
export function worldTime() { return (serverNow() - WORLD_EPOCH) / 1000; }

function pickLook(rand, kind) {
  const r = () => Math.floor(rand() * 1000);
  switch (kind) {
    case 'teacher':
      return { hair: r() % HAIR, shirt: 7 + (r() % 3 === 0 ? 1 : 0), pants: r() % 2, skin: r() % SKIN };
    case 'uncle':
      return { hair: 4, shirt: 8, pants: 3, skin: 1 + (r() % 2) };
    case 'guard':
      return { hair: 0, shirt: 8, pants: 0, skin: 1 + (r() % 2) };
    case 'cleaner':
      return { hair: 4 + (r() % 2), shirt: 3, pants: 3, skin: 1 + (r() % 3) };
    default:
      return { hair: r() % HAIR, shirt: r() % SHIRT, pants: r() % PANTS, skin: r() % SKIN };
  }
}

function roadLength(r) {
  let L = 0;
  for (let i = 0; i < r.pts.length - 1; i++) {
    L += Math.hypot(r.pts[i + 1][0] - r.pts[i][0], r.pts[i + 1][1] - r.pts[i][1]);
  }
  return L;
}

/** 取折线上距离 d 处的点与朝向 */
function pointAt(pts, d) {
  let acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
    const len = Math.hypot(bx - ax, by - ay);
    if (acc + len >= d || i === pts.length - 2) {
      const t = Math.min(1, Math.max(0, (d - acc) / (len || 1)));
      return {
        x: ax + (bx - ax) * t,
        y: ay + (by - ay) * t,
        vx: (bx - ax) / (len || 1),
        vy: (by - ay) / (len || 1),
      };
    }
    acc += len;
  }
  const p = pts[pts.length - 1];
  return { x: p[0], y: p[1], vx: 1, vy: 0 };
}

export function dirOf(vx, vy) {
  if (Math.abs(vx) > Math.abs(vy)) return vx > 0 ? 'right' : 'left';
  return vy > 0 ? 'down' : 'up';
}

export function createNpcs(world, seed = 20261101) {
  const rand = mulberry32(seed);
  const npcs = [];

  // 可走的路线：只取够长的路，NPC 沿路来回走
  const walks = MAP.roads
    .map((r) => ({ r, len: roadLength(r) }))
    .filter((o) => o.len > 90);
  const carRoads = walks.filter((o) => o.r.kind !== 'path');

  const walker = (kind, speed) => {
    const pool = kind === 'uncle' && carRoads.length ? carRoads : walks;
    const o = pool[Math.floor(rand() * pool.length)];
    const len = o.len;
    const npc = {
      kind,
      road: o.r,
      len,
      d: rand() * len * 0.9,
      sign: rand() < 0.5 ? 1 : -1,
      speed,
      phase: rand() * (len / speed) * 2,
      look: pickLook(rand, kind),
      x: 0, y: 0, dir: 'down', pose: 'stand', moving: true,
      animT: rand() * 10,
      seed: rand(),
    };
    npcs.push(npc);
    return npc;
  };

  // 1) 学生路人
  for (let i = 0; i < 26; i++) walker('student', 13 + rand() * 3);
  // 2) 教师
  for (let i = 0; i < 8; i++) walker('teacher', 12 + rand() * 3);

  // 3) 情侣：两个人并排走
  for (let i = 0; i < 7; i++) {
    const a = walker('student', 11 + rand() * 3);
    const b = {
      kind: 'student',
      road: a.road, len: a.len, d: a.d, sign: a.sign,
      speed: a.speed,
      phase: a.phase,
      look: pickLook(rand, 'student'),
      x: 0, y: 0, dir: 'down', pose: 'stand', moving: true,
      animT: rand() * 10, seed: rand(),
      partner: a, offset: 9,
    };
    a.partner = b;
    a.offset = 9;
    npcs.push(b);
  }

  // 4) 操场上跑步的人：绕跑道转圈
  const tracks = MAP.tracks || [];
  if (tracks.length) {
    for (let i = 0; i < 12; i++) {
      const t = tracks[i % tracks.length];
      const rx = t.w / 2 * (0.62 + rand() * 0.16);
      const ry = t.h / 2 * (0.62 + rand() * 0.16);
      // 目标是"略慢于玩家跑步"：玩家跑 148px/s ÷ 5px/m ≈ 29.6 m/s，取 26 m/s；
      // 椭圆上换算成角速度，跑道越大转得越慢（原来固定 2-3.8 弧度/秒，实际线速度高得离谱）
      const targetSpeed = 26;
      npcs.push({
        kind: 'runner',
        track: t,
        theta: rand() * Math.PI * 2,
        theta0: rand() * Math.PI * 2,
        rx, ry,
        cx: t.x + t.w / 2,
        cy: t.y + t.h / 2,
        speed: targetSpeed / Math.max(8, (rx + ry) / 2),   // 弧度/秒
        look: pickLook(rand, 'student'),
        x: 0, y: 0, dir: 'down', pose: 'stand', moving: true,
        animT: rand() * 10, seed: rand(),
      });
    }
  }

  // 5) 骑着三轮收车的大爷
  for (let i = 0; i < 3; i++) {
    const n = walker('uncle', 8 + rand() * 2);
    n.cart = true;
  }

  // 6) 保洁
  for (let i = 0; i < 5; i++) walker('cleaner', 7 + rand() * 2);

  // ---- 站着的 / 坐着的（挂在场景物上）----
  const props = world.props || [];
  const benches = props.filter((p) => p.kind === 'bench');
  const boards = props.filter((p) => p.kind === 'board');
  const gates = BUILDINGS.filter((b) => b.kind === 'gate');

  const put = (npc) => { npcs.push(npc); return npc; };
  const shuffle = (arr) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };

  // 长椅：单身学生 + 情侣
  const benchPool = shuffle(benches);
  let bi = 0;
  for (; bi < 12 && bi < benchPool.length; bi++) {
    const p = benchPool[bi];
    const npc = put({
      kind: 'sitter', bench: p, couple: false,
      x: p.x * PPM, y: p.y * PPM,
      dir: 'down', pose: 'sit', moving: false, animT: rand() * 10,
      look: pickLook(rand, 'student'), seed: rand(),
    });
    p.npc = npc;
    p.npcCouple = false;
  }
  for (let c = 0; c < 5 && bi < benchPool.length; c++, bi += 2) {
    const p = benchPool[bi];
    const p2 = benchPool[bi + 1] && Math.hypot(benchPool[bi + 1].x - p.x, benchPool[bi + 1].y - p.y) < 4
      ? benchPool[bi + 1] : null;
    const ca = Math.cos(p.ang || 0), sa = Math.sin(p.ang || 0);
    const off = 3.2;
    const a = put({
      kind: 'sitter', bench: p, couple: true,
      x: p.x * PPM - ca * off * PPM, y: p.y * PPM - sa * off * PPM,
      dir: 'down', pose: 'sit', moving: false, animT: rand() * 10,
      look: pickLook(rand, 'student'), seed: rand(),
    });
    const b = put({
      kind: 'sitter', bench: p2 || p, couple: true,
      x: p.x * PPM + ca * off * PPM, y: p.y * PPM + sa * off * PPM,
      dir: 'down', pose: 'sit', moving: false, animT: rand() * 10 + 1,
      look: pickLook(rand, 'student'), seed: rand(),
    });
    p.npc = a;
    p.npcCouple = true;
    p.coupleTwo = b;
    if (p2) { p2.npc = b; p2.npcCouple = true; }
  }

  // 告示牌前看通知的老师
  const boardPool = shuffle(boards);
  for (let i = 0; i < 7 && i < boardPool.length; i++) {
    const p = boardPool[i];
    put({
      kind: 'boardTeacher', board: p,
      x: p.x * PPM, y: p.y * PPM + 15,
      dir: 'up', pose: 'stand', moving: false, animT: rand() * 10,
      look: pickLook(rand, 'teacher'), seed: rand(),
    });
  }

  // 校门口站岗的保安
  for (const g of gates.slice(0, 6)) {
    put({
      kind: 'guard',
      x: (g.cx + (rand() - 0.5) * 6) * PPM,
      y: (g.y + g.h + 4) * PPM,
      dir: 'down', pose: 'stand', moving: false, animT: rand() * 10,
      look: pickLook(rand, 'guard'), seed: rand(),
    });
  }

  // 发传单的社团同学
  for (let i = 0; i < 5 && i < gatePositions(gates).length; i++) {
    const g = gatePositions(gates)[i];
    put({
      kind: 'flyer',
      x: g[0] * PPM, y: g[1] * PPM,
      dir: 'down', pose: 'stand', moving: false, animT: rand() * 10,
      look: pickLook(rand, 'student'), seed: rand(),
    });
  }

  // ---- 二校门：迎新人群（保证出生点附近热闹）----
  // 位置优先取 MAP.gates（xml 版真实轮廓）；std/osm 版退回历史硬编码
  const g0 = MAP.gates && MAP.gates[0];
  const GATE = g0 ? { x: g0.x + g0.w / 2, y: g0.y + g0.h / 2 } : { x: 1216.9, y: 1152 };
  const crowded = [];
  for (let i = 0; i < 18; i++) {
    const a = rand() * Math.PI * 2;
    const r = 6 + rand() * 22;
    const x = GATE.x + Math.cos(a) * r * 1.5;
    const y = GATE.y + 10 + Math.abs(Math.sin(a)) * r * 0.9;
    if (crowded.some((c) => Math.hypot(c[0] - x, c[1] - y) < 3.2)) continue;
    crowded.push([x, y]);
    put({
      kind: i < 3 ? 'flyer' : 'student',
      x: x * PPM, y: y * PPM,
      dir: y > GATE.y + 16 ? 'up' : 'down',
      pose: 'stand', moving: false, animT: rand() * 10,
      look: pickLook(rand, 'student'), seed: rand(),
      idle: true,
    });
  }
  // 门口两个志愿者，站得规整一点
  put({ kind: 'flyer', x: (GATE.x - 11) * PPM, y: (GATE.y + 17) * PPM, dir: 'up', pose: 'stand', moving: false, animT: 0, look: pickLook(rand, 'student'), seed: rand(), idle: true });
  put({ kind: 'flyer', x: (GATE.x + 11) * PPM, y: (GATE.y + 17) * PPM, dir: 'up', pose: 'stand', moving: false, animT: 2, look: pickLook(rand, 'student'), seed: rand(), idle: true });

  // 编辑器用稳定 id 关联场景文档：生成顺序固定，所以 n0、n1… 在所有客户端一致
  npcs.forEach((n, i) => { if (!n.eid) n.eid = 'n' + i; });

  // 初始摆位
  for (const n of npcs) placeNpc(n);
  return npcs;
}

/* ---------------- 场景文档：NPC 的持久化与编辑 ---------------- */

export const NPC_TYPES = [
  ['student', '同学'], ['teacher', '老师'], ['runner', '跑步同学'], ['uncle', '看车大爷'],
  ['cleaner', '保洁阿姨'], ['sitter', '坐着的同学'], ['boardTeacher', '看通知的老师'],
  ['guard', '保安'], ['flyer', '社团同学'],
];
const NPC_TYPE_SET = new Set(NPC_TYPES.map(([k]) => k));

/** 运行时 NPC → 文档条目（坐标统一用米，与树/场景物一致） */
export function npcToDoc(n) {
  return {
    eid: n.eid,
    kind: NPC_TYPE_SET.has(n.kind) ? n.kind : 'student',
    x: +(n.x / PPM).toFixed(3),
    y: +(n.y / PPM).toFixed(3),
    dir: n.dir || 'down',
    name: n.name || '',
    say: n.say || '',
    fixed: !!n.fixed,
    look: n.look,
    seed: n.seed,
  };
}

/** 按文档条目造一个运行时 NPC（编辑器新摆的都固定不动） */
export function makeDocNpc(o) {
  const kind = NPC_TYPE_SET.has(o.kind) ? o.kind : 'student';
  return {
    eid: o.eid || ('n' + Math.random().toString(36).slice(2, 10)),
    kind,
    name: o.name || '',
    say: o.say || '',
    fixed: true,
    x: (Number(o.x) || 0) * PPM,
    y: (Number(o.y) || 0) * PPM,
    dir: o.dir || 'down',
    pose: kind === 'sitter' ? 'sit' : 'stand',
    moving: false,
    animT: Math.random() * 10,
    seed: Number.isFinite(+o.seed) ? +o.seed : Math.random(),
    look: o.look || pickLook(Math.random, kind),
  };
}

/** 编辑器立即删除一个 NPC（同时清掉情侣 / 长椅上的反向引用） */
export function removeRuntimeNpc(npcs, n) {
  if (!n) return;
  detachNpc(n);
  const i = npcs.indexOf(n);
  if (i >= 0) npcs.splice(i, 1);
}

function detachNpc(n) {
  if (n.partner) { n.partner.partner = null; n.partner = null; }
  if (n.bench) {
    const b = n.bench;
    if (b.npc === n) { b.npc = null; b.npcCouple = false; }
    if (b.coupleTwo === n) b.coupleTwo = null;
  }
}

/**
 * 把文档覆盖到刚生成的 NPC 数组上（就地修改，保持外部引用）。
 * fixed=false 的条目只覆盖名字/台词，行走与跑步完全保持原样；
 * fixed=true 的条目（被拖动或新摆放）固定在指定位置，不再被世界时间推着走。
 */
export function applyNpcDoc(npcs, entries) {
  if (!Array.isArray(entries)) return;
  const byEid = new Map(entries.filter((e) => e && e.eid).map((e) => [e.eid, e]));
  for (let i = npcs.length - 1; i >= 0; i--) {
    const e = byEid.get(npcs[i].eid);
    if (e && e.removed) { detachNpc(npcs[i]); npcs.splice(i, 1); }
  }
  for (const n of npcs) {
    const e = byEid.get(n.eid);
    if (!e) continue;
    n.name = e.name || '';
    n.say = e.say || '';
    n.fixed = !!e.fixed;
    if (n.fixed) {
      n.x = (Number(e.x) || 0) * PPM;
      n.y = (Number(e.y) || 0) * PPM;
      if (e.dir) n.dir = e.dir;
      n.moving = false;
      n.road = null; n.track = null; n.partner = null; n.bench = null; n.board = null;
    }
  }
  for (const e of entries) {
    if (!e || e.removed || npcs.some((n) => n.eid === e.eid)) continue;
    npcs.push(makeDocNpc(e));
  }
}

function gatePositions(gates) {
  const out = [];
  for (const g of gates) {
    out.push([g.cx + 8, g.y + g.h + 8]);
    out.push([g.cx - 8, g.y + g.h + 8]);
  }
  return out;
}

/** 计算 NPC 当前坐标（走路 / 绕圈 / 静止） */
export function placeNpc(n) {
  if (n.kind === 'runner') {
    const x = n.cx + Math.cos(n.theta) * n.rx;
    const y = n.cy + Math.sin(n.theta) * n.ry;
    const vx = -Math.sin(n.theta) * n.rx;
    const vy = Math.cos(n.theta) * n.ry;
    n.x = x * PPM;
    n.y = y * PPM;
    n.dir = dirOf(vx, vy);
    return;
  }
  if (n.road) {
    const p = pointAt(n.road.pts, n.d);
    n.x = p.x * PPM;
    n.y = p.y * PPM;
    n.dir = dirOf(p.vx * n.sign, p.vy * n.sign);
  }
}

/** 每帧推进 */
export function updateNpcs(npcs, dt, wt) {
  if (wt === undefined) wt = worldTime();
  for (const n of npcs) {
    // 编辑器摆放 / 拖过的 NPC 固定在原地，不再由世界时间推进坐标
    if (n.fixed) { n.animT += dt * 0.4; n.moving = false; continue; }
    if (n.kind === 'runner') {
      // 绕跑道：位置直接由世界时间算出，所有人看到的是同一处
      n.theta = (n.theta0 + wt * n.speed) % (Math.PI * 2);
      n.animT = wt * 1.6;
      n.moving = true;
      placeNpc(n);
      continue;
    }
    if (!n.road) { n.animT += dt * 0.4; continue; }

    // 沿路来回走：三角波，由世界时间决定
    const legT = n.len / n.speed;
    const period = legT * 2;
    let t = (wt + n.phase) % period;
    if (t < 0) t += period;
    if (t < legT) { n.d = t * n.speed; n.sign = 1; }
    else { n.d = (period - t) * n.speed; n.sign = -1; }

    n.animT = wt;
    n.moving = true;
    placeNpc(n);

    if (n.partner) {
      const q = n.partner;
      const perp = q.dir === 'left' || q.dir === 'right' ? [0, 1] : [1, 0];
      n.x = q.x + perp[0] * 9;
      n.y = q.y + perp[1] * 9 + 2;
      n.dir = q.dir;
      n.animT = q.animT;
    }
  }
}

/** NPC 偶尔冒出来的自言自语（只有靠近时才触发） */
export const CHATTER = {
  student: ['这节课在三教……', '今天食堂有排骨！', '作业写完了吗', '走走走，要迟到了', '你带伞了吗', '听说今天有社团招新'],
  teacher: ['这个数据对不上啊', '下午还有组会', '论文改到第三稿了'],
  uncle: ['这车谁停的？', '让一让啊——', '又倒了，唉'],
  guard: ['刷卡进啊', '这边不能停'],
  cleaner: ['风又起来了', '刚扫完……'],
  runner: ['呼——呼——', '还有三圈'],
  flyer: ['社团招新了解一下！', '同学，扫码进群', '欢迎新同学！', '这边可以领校园地图'],
  sitter: ['晒不到太阳，挺好'],
  boardTeacher: ['时间又改了'],
};
