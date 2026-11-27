/**
 * 世界渲染：512px 分块离屏缓存（同 jlu.online 的 chunk 思路），按相机位置按需生成与回收。
 * 全部为程序化像素绘制，无外部贴图。
 */
import {
  MAP, PPM, WORLD_W, WORLD_H, CELL, BUILDINGS, SURFACE, roofOf, HOT_SPOTS,
  buildingRect, mulberry32, pointInPoly, distToSegment, TREES_SEED,
} from './world.js';
import { drawBike, BIKE_COLORS } from './sprites.js';
import { buildRoutes } from './bus.js';

const CHUNK = 512;
const CHUNKS_X = Math.ceil(WORLD_W / CHUNK);
const CHUNKS_Y = Math.ceil(WORLD_H / CHUNK);
const MAX_CACHED = 24;      // 视口 3×2 + 一圈预取，约 24 MB
const KEEP_RADIUS = 2;      // 保留相机周围 2 个区块，其余回收

function hash2(x, y) {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** 有坡屋顶的建筑类型 */
const PITCHED = { hall: 1, library: 1, dorm: 1, canteen: 1, gym: 1 };

/** 可交互场景物的碰撞半宽/半高（px） */
const OBJ_SIZE = {
  bin: [5, 4],
  board: [13, 3],
  vending: [7, 4],
  shuttle: [5, 3],
  postbox: [5, 4],
  fountain: [5, 4],
  locker: [13, 4],
  cat: [5, 4],
  cone: [4, 4],
  hydrant: [4, 4],
};

/** 视觉缩放：让物件和 30px 高的人物成比例（1 米 ≈ 17px） */
const OBJ_SCALE = {
  bin: 1.25, board: 1.1, vending: 1.4, shuttle: 1.25, postbox: 1.3,
  fountain: 1.4, locker: 1.3, cat: 1.2, cone: 1.2, hydrant: 1.2,
};

/** 把多边形按比例向质心收缩（做屋脊 / 女儿墙用） */
function insetRing(ring, t) {
  let cx = 0, cy = 0;
  for (const [x, y] of ring) { cx += x; cy += y; }
  cx /= ring.length; cy /= ring.length;
  return ring.map(([x, y]) => [x + (cx - x) * t, y + (cy - y) * t]);
}

/**
 * "简单形状"建筑 = 面积 / 凸包面积 >= 0.90。
 * 凸多边形的质心必在内部，向质心收缩（做坡屋顶/女儿墙）安全；
 * 真正的凹形（C 形宿舍、十字形楼、环形看台，比值约 0.4-0.7）收缩会翻折穿模。
 * 注意：不能用"是否凹"直接判——轮廓上的微小毛刺（底图反推的锯齿）也会判凹，
 * 但那些楼做坡屋顶完全正常，用凸包比能放过它们、只拦真正的大凹陷。
 */
const _simpleCache = new WeakMap();
function polyAreaAbs(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}
function hullArea(pts) {
  if (pts.length < 3) return polyAreaAbs(pts) || 1;
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  lower.pop(); upper.pop();
  return polyAreaAbs(lower.concat(upper)) || 1;
}
function isSimpleBuilding(b) {
  let v = _simpleCache.get(b);
  if (v !== undefined) return v;
  const r = b.ring;
  v = r.length < 3 ? true : polyAreaAbs(r) / hullArea(r) >= 0.9;
  _simpleCache.set(b, v);
  return v;
}

const M = (v) => v * PPM;   // 米 → 像素

function polyPath(ctx, pts, dx = 0, dy = 0) {
  ctx.beginPath();
  ctx.moveTo(M(pts[0][0]) + dx, M(pts[0][1]) + dy);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(M(pts[i][0]) + dx, M(pts[i][1]) + dy);
  ctx.closePath();
}

export class WorldRenderer {
  /** sceneDoc 为本地持久化的场景文档；不存在时才按固定种子生成一次 */
  constructor(sceneDoc = null) {
    this.chunks = new Map();
    this.detail = 2;            // 0 低 / 1 中 / 2 高：影响花草细节与缓存上限
    // 地标门：std/osm 版无 MAP.gates 时用默认位置（OSM 里没有二校门的轮廓）；
    // xml 版由生成脚本写入 MAP.gates（man_made=ceremonial_gate 的真实轮廓）
    this.gates = (MAP.gates && MAP.gates.length)
      ? MAP.gates
      : [{ id: 'ergxiaomen', name: '二校门', x: 1207.9, y: 1146.0, w: 18, h: 7 }];
    // 生成专用碰撞栅格：忽略所有人工 hidden 标记。
    // 树/花草/街景小品生成时会按 blockedAt 判定落点，一旦 hidden 因覆盖层加载结果
    // 不同而改变，rand() 的调用次数就会错位，整张图的路障/告示牌/花草位置全变。
    // 场景文档化后生成只发生一次，这份栅格仍保留给首次生成使用。
    this.propCollision = this.buildCollision(true);
    this.collision = this.buildCollision();
    this.buildRoadIndex();
    this.busRoutes = buildRoutes();
    this.bridges = this.findBridges();
    this.aprons = this.buildAprons();
    this.roads = this.buildRoads();
    if (sceneDoc && Array.isArray(sceneDoc.trees) && Array.isArray(sceneDoc.props)) {
      this.applyScene(sceneDoc);
    } else {
      this.trees = this.generateTrees();
      this.indexTrees();
      this.props = this.generateProps();
      // generateProps 已给自行车编号并写入 nextBikeId
      this.indexProps();
    }
    this.labels = MAP.labels;
  }

  /** 重建树的 64px 空间索引 */
  indexTrees() {
    this.treeBuckets = new Map();
    for (const t of this.trees) {
      const k = Math.floor(t.x * PPM / 64) + ',' + Math.floor(t.y * PPM / 64);
      if (!this.treeBuckets.has(k)) this.treeBuckets.set(k, []);
      this.treeBuckets.get(k).push(t);
    }
  }

  /** 重建场景物的空间索引、自行车 id 表、站牌表 */
  indexProps() {
    this.propBuckets = new Map();
    this.propsById = new Map();
    this.busStopProps = [];
    if (!Number.isFinite(this.nextBikeId)) this.nextBikeId = 0;
    for (const p of this.props) {
      if (p.kind === 'bike' && !p.id) p.id = 'bk' + (this.nextBikeId++);
      const k = Math.floor(p.x * PPM / 64) + ',' + Math.floor(p.y * PPM / 64);
      if (!this.propBuckets.has(k)) this.propBuckets.set(k, []);
      this.propBuckets.get(k).push(p);
      if (p.id) this.propsById.set(p.id, p);
      if (p.kind === 'busstop') this.busStopProps.push(p);
    }
  }

  /**
   * 用场景文档整体替换树与场景物。
   * preserveBikes=true 时保留当前各自行车的运行时位置（编辑途中别人正在骑的车不会被拉回原位）。
   */
  applyScene(doc, preserveBikes = false) {
    const runtime = new Map();
    if (preserveBikes && this.propsById) {
      for (const [id, p] of this.propsById) {
        runtime.set(id, { x: p.x, y: p.y, ang: p.ang, hidden: !!p.hidden, taken: !!p.taken });
      }
    }
    // 隐藏树不进入世界（树根碰撞也随之消失）
    this.trees = (doc.trees || []).filter((t) => !t.hidden).map((t) => ({ ...t }));
    this.indexTrees();

    let maxBk = -1;
    for (const p of doc.props || []) {
      if (p.kind !== 'bike' || !p.id) continue;
      const n = Number(String(p.id).replace(/^bk/, ''));
      if (Number.isFinite(n) && n > maxBk) maxBk = n;
    }
    this.nextBikeId = maxBk + 1;
    // removed 是开发者删除；taken/hidden 是运行时状态，不写进文档也不从文档恢复
    this.props = (doc.props || []).filter((p) => !p.removed).map((p) => {
      const q = { ...p };
      q.taken = false;
      if (q.kind === 'bike') {
        delete q.hidden;
        q.home = q.home ? { ...q.home } : { x: q.x, y: q.y, ang: q.ang || 0 };
        const r = runtime.get(q.id);
        if (r) Object.assign(q, r);
      }
      return q;
    });
    this.indexProps();
    this.chunks.clear();
  }

  /* ---------------- 自行车的远端状态同步 ----------------
   * 场景物生成是确定性的（固定种子），各客户端初始一致；
   * 只有"被骑走 / 停在别处"这种运行时变化需要服务端广播。
   */
  setBikeHidden(id, hidden) {
    const p = this.propsById.get(id);
    if (!p) return;
    p.hidden = !!hidden;
    this.invalidateAt(p.x, p.y);
  }

  /** 车辆移动到新位置（下车停放），同步维护空间索引 */
  relocateBike(id, x, y, ang) {
    const p = this.propsById.get(id);
    if (!p || !Number.isFinite(x) || !Number.isFinite(y)) return;
    this.invalidateAt(p.x, p.y);
    const oldKey = Math.floor(p.x * PPM / 64) + ',' + Math.floor(p.y * PPM / 64);
    const arr = this.propBuckets.get(oldKey);
    if (arr) { const i = arr.indexOf(p); if (i >= 0) arr.splice(i, 1); }
    p.x = x; p.y = y;
    if (ang != null) p.ang = ang;
    p.hidden = false;
    p.taken = false;
    const k = Math.floor(x * PPM / 64) + ',' + Math.floor(y * PPM / 64);
    if (!this.propBuckets.has(k)) this.propBuckets.set(k, []);
    this.propBuckets.get(k).push(p);
    this.invalidateAt(x, y);
  }

  /** 骑手掉线：车回到初始位置 */
  resetBike(id) {
    const p = this.propsById.get(id);
    if (!p) return;
    if (p.home) this.relocateBike(id, p.home.x, p.home.y, p.home.ang);
    else this.setBikeHidden(id, false);
  }

  /** 拖动场景物 / 树：增量维护空间索引与分块缓存，避免每次重建成千上万个对象 */
  moveEntity(isProp, ref, x, y) {
    const list = isProp ? this.props : this.trees;
    const buckets = isProp ? this.propBuckets : this.treeBuckets;
    if (!list.includes(ref) || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const ox = ref.x, oy = ref.y;
    const oldKey = Math.floor(ox * PPM / 64) + ',' + Math.floor(oy * PPM / 64);
    const arr = buckets.get(oldKey);
    if (arr) { const i = arr.indexOf(ref); if (i >= 0) arr.splice(i, 1); }
    ref.x = x; ref.y = y;
    if (isProp && ref.kind === 'bike' && ref.home) { ref.home.x = x; ref.home.y = y; }
    const k = Math.floor(x * PPM / 64) + ',' + Math.floor(y * PPM / 64);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(ref);
    this.invalidateAt(ox * PPM, oy * PPM);
    this.invalidateAt(x * PPM, y * PPM);
  }

  /** 道路空间索引（64m 网格），避免逐棵树遍历两千多条路 */
  buildRoadIndex() {
    this.roadBuckets = new Map();
    const put = (k, v) => {
      let a = this.roadBuckets.get(k);
      if (!a) this.roadBuckets.set(k, (a = []));
      a.push(v);
    };
    for (const r of MAP.roads) {
      for (let i = 0; i < r.pts.length - 1; i++) {
        const [ax, ay] = r.pts[i], [bx, by] = r.pts[i + 1];
        put(Math.floor(((ax + bx) / 2) / 64) + ',' + Math.floor(((ay + by) / 2) / 64),
          { ax, ay, bx, by, half: r.w / 2 });
      }
    }
  }

  /** 建筑周边的硬化铺装（地砖）：让地面不再全是草地 */
  buildAprons() {
    const out = [];
    for (const b of BUILDINGS) {
      if (b.area < 70) continue;
      const m = b.area > 900 ? 5.2 : b.area > 300 ? 3.6 : 2.4;
      const k = 1 + m / Math.max(8, Math.sqrt(b.area) / 2);
      const ring = b.ring.map(([x, y]) => [b.cx + (x - b.cx) * k, b.cy + (y - b.cy) * k]);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of ring) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
      out.push({ ring, x0, y0, x1, y1, seed: hash2(Math.round(b.cx * 5), Math.round(b.cy * 7)) });
      // 大建筑门前再补一块广场
      if (b.area > 700 && ['gate', 'hall', 'library', 'canteen', 'gym', 'office'].includes(b.kind)) {
        const depth = 9 + Math.min(16, b.h * 0.4);
        const px0 = b.x + b.w * 0.1, px1 = b.x + b.w * 0.9;
        const py0 = b.y + b.h + 1.2, py1 = b.y + b.h + depth;
        out.push({
          ring: [[px0, py0], [px1, py0], [px1, py1], [px0, py1]],
          x0: px0, y0: py0, x1: px1, y1: py1,
          seed: hash2(Math.round(px0), Math.round(py1)),
        });
      }
    }
    return out;
  }

  /** 画铺装（地砖 + 砖缝） */
  drawPaving(c, gx0, gy0) {
    for (const a of this.aprons) {
      const px0 = a.x0 * PPM, px1 = a.x1 * PPM, py0 = a.y0 * PPM, py1 = a.y1 * PPM;
      if (px1 < gx0 - 10 || px0 > gx0 + CHUNK + 10) continue;
      if (py1 < gy0 - 10 || py0 > gy0 + CHUNK + 10) continue;
      c.beginPath();
      c.moveTo(M(a.ring[0][0]), M(a.ring[0][1]));
      for (let i = 1; i < a.ring.length; i++) c.lineTo(M(a.ring[i][0]), M(a.ring[i][1]));
      c.closePath();
      c.fillStyle = shade(SURFACE.plaza, (a.seed - 0.5) * 10);
      c.fill();
      // 砖缝
      c.save();
      c.clip();
      c.strokeStyle = 'rgba(150,140,118,.28)';
      c.lineWidth = 1;
      for (let y = a.y0; y < a.y1; y += 2.6) {
        c.beginPath(); c.moveTo(M(a.x0), M(y)); c.lineTo(M(a.x1), M(y)); c.stroke();
      }
      for (let x = a.x0; x < a.x1; x += 2.6) {
        c.beginPath(); c.moveTo(M(x), M(a.y0)); c.lineTo(M(x), M(a.y1)); c.stroke();
      }
      c.restore();
      // 边缘
      c.strokeStyle = 'rgba(120,112,96,.35)';
      c.lineWidth = 1;
      c.beginPath();
      c.moveTo(M(a.ring[0][0]), M(a.ring[0][1]));
      for (let i = 1; i < a.ring.length; i++) c.lineTo(M(a.ring[i][0]), M(a.ring[i][1]));
      c.closePath();
      c.stroke();
    }
  }

  /** 点是否落在水面多边形内（单位：米）。用于生成物件时避开湖面 */
  isWater(x, y) {
    if (!this.waterBoxes) {
      this.waterBoxes = MAP.water.map((w) => {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const [px, py] of w.pts) { if (px < x0) x0 = px; if (py < y0) y0 = py; if (px > x1) x1 = px; if (py > y1) y1 = py; }
        return { pts: w.pts, x0, y0, x1, y1 };
      });
    }
    for (const b of this.waterBoxes) {
      if (x < b.x0 - 0.5 || x > b.x1 + 0.5 || y < b.y0 - 0.5 || y > b.y1 + 0.5) continue;
      if (pointInPoly(x, y, b.pts)) return true;
    }
    return false;
  }

  /**
   * 编辑后重建。传 doc 时同时用文档刷新树与场景物；
   * 不传则只重建受建筑/道路编辑影响的派生数据（保留物件与树，省时间）。
   */
  reload(doc = null) {
    if (doc) this.applyScene(doc, true);
    this.collision = this.buildCollision();
    this.buildRoadIndex();
    this.bridges = this.findBridges();
    this.aprons = this.buildAprons();
    this.roads = this.buildRoads();
    this.chunks.clear();
  }

  /** 跨水路段（桥）：中点在任一水面内的路段 */
  findBridges() {
    // 给每个水面算个包围盒，采样时先做快速排除
    const boxes = MAP.water.map((w) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of w.pts) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
      return { w, x0, y0, x1, y1 };
    });
    const inWater = (x, y) => {
      for (const b of boxes) {
        if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) continue;
        if (pointInPoly(x, y, b.w.pts)) return true;
      }
      return false;
    };
    const out = [];
    const N = 12;
    for (const r of MAP.roads) {
      for (let i = 0; i < r.pts.length - 1; i++) {
        const a = r.pts[i], b = r.pts[i + 1];
        // 沿路段采样，找出真正在水里的那一段
        let t0 = null;
        for (let k = 0; k <= N; k++) {
          const t = k / N;
          const x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
          const w = inWater(x, y);
          if (w && t0 === null) t0 = t;
          else if (!w && t0 !== null) {
            out.push({ ax: a[0] + (b[0] - a[0]) * t0, ay: a[1] + (b[1] - a[1]) * t0, bx: x, by: y, w: r.w, kind: r.kind });
            t0 = null;
          }
        }
        if (t0 !== null) {
          out.push({ ax: a[0] + (b[0] - a[0]) * t0, ay: a[1] + (b[1] - a[1]) * t0, bx: b[0], by: b[1], w: r.w, kind: r.kind });
        }
      }
    }
    return out;
  }

  /** 桥面 + 栏杆 */
  drawBridge(c, br) {
    let ax = br.ax, ay = br.ay, bx = br.bx, by = br.by;
    // 两端各向岸上多铺 2.5m，栏杆才接得上路沿
    const L = Math.hypot(bx - ax, by - ay) || 1;
    const ux = (bx - ax) / L, uy = (by - ay) / L;
    ax -= ux * 2.5; ay -= uy * 2.5;
    bx += ux * 2.5; by += uy * 2.5;

    const px1 = M(ax), py1 = M(ay), px2 = M(bx), py2 = M(by);
    const w = br.w * PPM;
    const len = Math.hypot(px2 - px1, py2 - py1) || 1;
    const nx = -(py2 - py1) / len, ny = (px2 - px1) / len;
    const half = w / 2 + 3;

    // 桥体投影（桥面比路面宽一圈）
    c.lineCap = 'butt';
    c.strokeStyle = 'rgba(34,40,46,.5)';
    c.lineWidth = w + 9;
    c.beginPath(); c.moveTo(px1, py1); c.lineTo(px2, py2); c.stroke();

    // 桥面铺装
    c.strokeStyle = br.kind === 'path' ? '#b3a58c' : '#7c8188';
    c.lineWidth = w + 2;
    c.beginPath(); c.moveTo(px1, py1); c.lineTo(px2, py2); c.stroke();
    c.strokeStyle = 'rgba(255,255,255,.16)';
    c.lineWidth = Math.max(1.5, w * 0.2);
    c.beginPath(); c.moveTo(px1, py1); c.lineTo(px2, py2); c.stroke();

    // 两侧路缘 + 栏杆
    for (const sgn of [-1, 1]) {
      const ox = nx * half * sgn, oy = ny * half * sgn;
      // 路缘石
      c.strokeStyle = '#5b5548';
      c.lineWidth = 2.4;
      c.beginPath();
      c.moveTo(px1 + ox, py1 + oy);
      c.lineTo(px2 + ox, py2 + oy);
      c.stroke();
      // 栏杆扶手
      c.strokeStyle = '#f2ecdc';
      c.lineWidth = 1.6;
      c.beginPath();
      c.moveTo(px1 + ox * 1.18, py1 + oy * 1.18);
      c.lineTo(px2 + ox * 1.18, py2 + oy * 1.18);
      c.stroke();
      // 立柱
      const n = Math.max(3, Math.round(len / 7));
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const px = px1 + (px2 - px1) * t + ox * 1.18;
        const py = py1 + (py2 - py1) * t + oy * 1.18;
        c.fillStyle = '#fdf8ea';
        c.fillRect(px - 1.3, py - 1.3, 2.6, 2.6);
        c.fillStyle = 'rgba(80,70,56,.45)';
        c.fillRect(px - 0.5, py + 1, 1, 1);
      }
    }
  }

  nearRoadFast(x, y, pad) {
    const bx = Math.floor(x / 64), by = Math.floor(y / 64);
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const list = this.roadBuckets.get((bx + i) + ',' + (by + j));
        if (!list) continue;
        for (const s of list) {
          if (distToSegment(x, y, s.ax, s.ay, s.bx, s.by) < s.half + pad) return true;
        }
      }
    }
    return false;
  }

  /** 街景小品：路灯、长椅、自行车 */
  generateProps() {
    const rand = mulberry32(TREES_SEED + 7);
    const W_M = WORLD_W / PPM, H_M = WORLD_H / PPM;
    const props = [];
    const okAt = (x, y, pad) => {
      if (x < 6 || y < 6 || x > W_M - 6 || y > H_M - 6) return false;
      if (this.propBlockedAt(x * PPM, y * PPM)) return false;
      if (this.isWater(x, y)) return false;
      // 不落在路面上（路沿外，含桥面）
      if (this.nearRoadFast(x, y, pad === undefined ? 0.9 : pad)) return false;
      return true;
    };

    // 路灯：车行道两侧，约每 34m 一根，交错布置
    for (const r of MAP.roads) {
      if (r.kind === 'path') continue;
      for (let i = 0; i < r.pts.length - 1; i++) {
        const [ax, ay] = r.pts[i], [bx, by] = r.pts[i + 1];
        const len = Math.hypot(bx - ax, by - ay);
        if (len < 14) continue;
        const n = Math.max(1, Math.floor(len / 24));
        const nx = -(by - ay) / len, ny = (bx - ax) / len;
        const off = r.w / 2 + 1.8;
        for (let k = 0; k < n; k++) {
          const t = (k + 0.5) / n;
          const px = ax + (bx - ax) * t, py = ay + (by - ay) * t;
          const side = k % 2 === 0 ? 1 : -1;
          const lx = px + nx * off * side, ly = py + ny * off * side;
          if (okAt(lx, ly)) props.push({ kind: 'lamp', x: lx, y: ly });
        }
      }
    }

    // 长椅：沿步道/支路外侧
    for (const r of MAP.roads) {
      if (r.kind !== 'path' && r.kind !== 'road') continue;
      for (let i = 0; i < r.pts.length - 1; i++) {
        const [ax, ay] = r.pts[i], [bx, by] = r.pts[i + 1];
        const len = Math.hypot(bx - ax, by - ay);
        if (len < 30) continue;
        if (rand() < 0.45) continue;
        const n = Math.max(1, Math.floor(len / 80));
        const nx = -(by - ay) / len, ny = (bx - ax) / len;
        const off = r.w / 2 + 2.2;
        for (let k = 0; k < n; k++) {
          const t = (k + 0.5) / n;
          const px = ax + (bx - ax) * t, py = ay + (by - ay) * t;
          const side = rand() > 0.5 ? 1 : -1;
          const bx2 = px + nx * off * side, by2 = py + ny * off * side;
          const ang = Math.atan2(by - ay, bx - ax);
          if (okAt(bx2, by2)) props.push({ kind: 'bench', x: bx2, y: by2, ang, hl: 15, hw: 5, seed: rand() });
        }
      }
    }

    // 自行车：宿舍楼下成排
    // 不跳过 hidden 建筑：人工隐藏属于编辑层，不能改变随机序列的消费次数
    for (const b of BUILDINGS) {
      if (rand() < 0.55) continue;
      if (b.kind !== 'dorm' || b.area < 260) continue;
      if (rand() < 0.55) continue;
      const cnt = 2 + Math.floor(rand() * 4);
      const y = b.y + b.h + 3.2;
      const baseAng = b.w >= b.h ? 0 : Math.PI / 2;
      for (let i = 0; i < cnt; i++) {
        const x = b.x + 2 + rand() * Math.max(1, b.w - 4);
        const ang = baseAng + (rand() - 0.5) * 0.35;
        if (okAt(x, y)) props.push({ kind: 'bike', x, y, ang, hl: 13, hw: 4.5, color: Math.floor(rand() * 6), seed: rand() });
      }
    }

    // 花丛：沿路两侧成簇，把路"镶边"（步道密、车道稀）
    for (const r of MAP.roads) {
      const isPath = r.kind === 'path';
      for (let i = 0; i < r.pts.length - 1; i++) {
        const [ax, ay] = r.pts[i], [bx, by] = r.pts[i + 1];
        const len = Math.hypot(bx - ax, by - ay);
        if (len < 10) continue;
        const n = Math.max(1, Math.floor(len / (isPath ? 10 : 16)));
        const nx = -(by - ay) / len, ny = (bx - ax) / len;
        const off = r.w / 2 + (isPath ? 1.4 : 2.6);
        for (let k = 0; k < n; k++) {
          const t = (k + rand() * 0.8) / n;
          const px = ax + (bx - ax) * t, py = ay + (by - ay) * t;
          const side = rand() > 0.5 ? 1 : -1;
          const fx = px + nx * off * side, fy = py + ny * off * side;
          if (!okAt(fx, fy)) continue;
          if (rand() < (isPath ? 0.3 : 0.56)) continue;
          props.push({ kind: 'flowers', x: fx, y: fy, seed: rand(), n: 4 + Math.floor(rand() * 4) });
        }
      }
    }

    // 花坛：贴着建筑南侧摆几处（校门、教学楼、食堂门口最常见）
    for (const b of BUILDINGS) {
      if (b.kind === 'dorm' || b.area < 200) continue;
      if (b.kind === 'dorm' || b.area < 200) continue;
      if (rand() < 0.62) continue;
      const cnt = 1 + Math.floor(rand() * 3);
      for (let i = 0; i < cnt; i++) {
        const x = b.x + 3 + rand() * Math.max(1, b.w - 6);
        const y = b.y + b.h + 2.6;
        if (!okAt(x, y)) continue;
        props.push({ kind: 'flowers', x, y, seed: rand(), n: 5 + Math.floor(rand() * 3) });
      }
    }

    // 草坪上的花点与灌木
    for (const lawn of MAP.lawns) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const [x, y] of lawn.pts) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      const area = (x1 - x0) * (y1 - y0);
      const tryOn = (x, y) => {
        if (x < 6 || y < 6 || x > W_M - 6 || y > H_M - 6) return false;
        if (!pointInPoly(x, y, lawn.pts)) return false;
        if (this.propBlockedAt(x * PPM, y * PPM)) return false;
        if (this.isWater(x, y)) return false;
        return !this.nearRoadFast(x, y, 1.6);
      };
      const flowers = Math.min(320, Math.floor(area / 300));
      for (let i = 0; i < flowers; i++) {
        const x = x0 + rand() * (x1 - x0), y = y0 + rand() * (y1 - y0);
        if (!tryOn(x, y)) continue;
        props.push({ kind: 'flowers', x, y, seed: rand(), n: 3 + Math.floor(rand() * 3) });
      }
      const bushes = Math.min(48, Math.floor(area / 1400));
      for (let i = 0; i < bushes; i++) {
        const x = x0 + rand() * (x1 - x0), y = y0 + rand() * (y1 - y0);
        if (!tryOn(x, y)) continue;
        props.push({ kind: 'bush', x, y, seed: rand() });
      }
    }

    // ---- 可交互场景物 ----
    const placedObjs = [];
    // 校车站牌已并入两条巴士线路，不再单独生成
    const CAP = { bin: 90, board: 42, vending: 46, locker: 40, fountain: 24, postbox: 22, hydrant: 45, cone: 32, cat: 46 };
    const countOf = (kind) => placedObjs.reduce((n, o) => n + (o.kind === kind ? 1 : 0), 0);
    const pushObj = (kind, x, y, ang) => {
      if (countOf(kind) >= (CAP[kind] || 40)) return false;
      if (!okAt(x, y, 1.2)) return false;
      for (const p of placedObjs) if (Math.hypot(p.x - x, p.y - y) < 3.2) return false;
      const s = OBJ_SIZE[kind] || [5, 4];
      const obj = { kind, x, y, ang: ang || 0, hl: s[0], hw: s[1], use: true, seed: rand() };
      placedObjs.push(obj);
      props.push(obj);
      return true;
    };
    const frontOf = (b, off) => [b.x + b.w * (0.2 + rand() * 0.6), b.y + b.h + off];

    // 1) 建筑门口：按类型配（食堂垃圾桶、宿舍快递柜、图书馆公告栏……）
    for (const b of BUILDINGS) {
      if (b.area < 120) continue;
      if (b.area < 120) continue;
      const roll = rand();
      let kind = null;
      if (b.kind === 'canteen') kind = roll < 0.55 ? 'bin' : 'vending';
      else if (b.kind === 'dorm') kind = roll < 0.4 ? 'locker' : roll < 0.72 ? 'bin' : 'vending';
      else if (b.kind === 'library') kind = roll < 0.55 ? 'board' : 'bin';
      else if (b.kind === 'gym') kind = roll < 0.55 ? 'fountain' : 'bin';
      else if (b.kind === 'gate') kind = roll < 0.5 ? 'board' : 'postbox';
      else if (b.kind === 'office') kind = roll < 0.5 ? 'postbox' : 'bin';
      else if (b.kind === 'hall') kind = roll < 0.5 ? 'board' : 'bin';
      else if (roll < 0.35) kind = 'bin';
      else if (roll < 0.55) kind = 'board';
      else if (roll < 0.72) kind = 'vending';
      else if (roll < 0.85) kind = 'cone';
      else kind = null;
      if (!kind) continue;
      const [x, y] = frontOf(b, 2.6);
      pushObj(kind, x, y, 0);
    }

    // 2) 沿车行道：校车站牌 + 消防栓
    for (const r of MAP.roads) {
      if (r.kind === 'path') continue;
      for (let i = 0; i < r.pts.length - 1; i++) {
        const [ax, ay] = r.pts[i], [bx, by] = r.pts[i + 1];
        const len = Math.hypot(bx - ax, by - ay);
        if (len < 40) continue;
        const ang = Math.atan2(by - ay, bx - ax);
        const nx = -(by - ay) / len, ny = (bx - ax) / len;
        const nHy = Math.max(1, Math.floor(len / 260));
        for (let k = 0; k < nHy; k++) {
          const t = (k + 0.5) / nHy;
          const px = ax + (bx - ax) * t, py = ay + (by - ay) * t;
          const side = rand() > 0.5 ? 1 : -1;
          const off = r.w / 2 + 2.0;
          if (rand() < 0.55) pushObj('hydrant', px + nx * off * side, py + ny * off * side, ang);
        }
      }
    }

    // 3) 操场边：直饮水
    for (const t of MAP.tracks) {
      for (let i = 0; i < 3; i++) {
        const x = t.x + t.w * (0.15 + rand() * 0.7);
        const y = t.y + t.h + 4 + rand() * 6;
        pushObj('fountain', x, y, 0);
      }
    }

    // 4) 草坪 / 水边：校园猫
    for (const lawn of MAP.lawns) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const [x, y] of lawn.pts) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      if ((x1 - x0) * (y1 - y0) < 500) continue;
      for (let i = 0; i < 2; i++) {
        if (rand() > 0.22) continue;
        const x = x0 + rand() * (x1 - x0), y = y0 + rand() * (y1 - y0);
        if (!pointInPoly(x, y, lawn.pts)) continue;
        pushObj('cat', x, y, rand() * 6.28);
      }
    }

    // 5) 补量：哪类太少就沿路边再补几个
    const TARGET = CAP;
    const roadPts = [];
    for (const r of MAP.roads) {
      onSeg: for (let i = 0; i < r.pts.length - 1; i++) {
        const [ax, ay] = r.pts[i], [bx, by] = r.pts[i + 1];
        const len = Math.hypot(bx - ax, by - ay);
        if (len < 24) continue;
        const n = Math.max(1, Math.floor(len / 26));
        const nx = -(by - ay) / len, ny = (bx - ax) / len;
        const ang = Math.atan2(by - ay, bx - ax);
        for (let k = 0; k < n; k++) {
          const t = (k + 0.5) / n;
          const px = ax + (bx - ax) * t, py = ay + (by - ay) * t;
          const side = rand() > 0.5 ? 1 : -1;
          const off = r.w / 2 + 2.2;
          roadPts.push([px + nx * off * side, py + ny * off * side, ang]);
          if (roadPts.length > 4000) break onSeg;
        }
      }
    }
    for (const kind of Object.keys(TARGET)) {
      let need = TARGET[kind] - countOf(kind);
      if (need <= 0) continue;
      for (let tries = 0; tries < 900 && need > 0; tries++) {
        const c = roadPts[Math.floor(rand() * roadPts.length)];
        if (!c) break;
        if (pushObj(kind, c[0], c[1], c[2])) need--;
      }
    }

    // ---- 校园巴士站牌（沿两条线路均匀布点）----
    this.busStopProps = [];
    for (const route of this.busRoutes) {
      for (let k = 0; k < route.stops.length; k++) {
        const st = route.stops[k];
        const prop = {
          kind: 'busstop', x: st.x, y: st.y, ang: 0, hl: 4, hw: 4, use: true,
          seed: k / route.stops.length, routeId: route.id, stopIndex: k, stopD: st.d, color: route.color,
        };
        props.push(prop);
        this.busStopProps.push(prop);
      }
    }

    // ---- 主要传送点旁备几辆车（刚传过来就能骑走）----
    const bikeNear = [];
    for (const sp of HOT_SPOTS) {
      const want = sp.id === HOT_SPOTS[0].id ? 6 : 4;
      let placed = 0;
      for (let a = 0; a < 20 && placed < want; a++) {
        const ang = a * 0.72 + 0.4;
        const r = 8.5 + (a % 3) * 2.4;
        const x = sp.x + Math.cos(ang) * r;
        const y = sp.y + Math.sin(ang) * r * 0.85;
        if (!okAt(x, y, 1.4)) continue;
        if (bikeNear.some((q) => Math.hypot(q[0] - x, q[1] - y) < 4.2)) continue;
        bikeNear.push([x, y]);
        props.push({
          kind: 'bike', x, y, ang: ang + Math.PI / 2,
          hl: 13, hw: 4.5, color: Math.floor(rand() * 6), seed: rand(),
        });
        placed++;
      }
    }

    // ---- 二校门的欢迎横幅 ----
    props.push({ kind: 'banner', x: 1216.9, y: 1197.0, ang: 0, text: '欢迎来到清华园', seed: 0.3, use: true });
    props.push({ kind: 'banner', x: 1216.9, y: 1124.0, ang: 0, text: '自强不息 厚德载物', seed: 0.7, use: true });

    // 自行车统一编号：生成顺序确定 → 所有客户端的 id 完全一致，服务端才能按 id 同步"被骑走 / 停到别处"
    let bkSeq = 0;
    for (const p of props) {
      if (p.kind !== 'bike' || p.id) continue;
      p.id = 'bk' + (bkSeq++);
      p.home = { x: p.x, y: p.y, ang: p.ang || 0 };   // 记住原位，骑手掉线时复位
    }
    this.nextBikeId = bkSeq;

    return props;
  }

  /** 行道树 + 绿地树（避开建筑、水面、路面、广场、操场） */
  generateTrees() {
    const rand = mulberry32(TREES_SEED);
    const W_M = WORLD_W / PPM, H_M = WORLD_H / PPM;
    const trees = [];
    // 4 种树型，按固定 seed 分配（不额外消费 rand，保证场景物位置不变）
    const KIND = (seed) => seed < 0.30 ? 'round' : seed < 0.52 ? 'autumn' : seed < 0.78 ? 'conifer' : 'poplar';
    const tryPlace = (x, y, scale) => {
      if (x < 8 || y < 8 || x > W_M - 8 || y > H_M - 8) return;
      if (this.propBlockedAt(x * PPM, y * PPM)) return;
      if (this.nearRoadFast(x, y, 2.0)) return;
      for (const p of MAP.plazas) if (pointInPoly(x, y, p.pts)) return;
      for (const t of MAP.tracks) {
        if (x > t.x - 2 && x < t.x + t.w + 2 && y > t.y - 2 && y < t.y + t.h + 2) return;
      }
      const seed = rand();
      trees.push({ x, y, s: scale, seed, kind: KIND(seed) });
    };

    for (const road of MAP.roads) {
      if (road.kind === 'path' && road.w < 4.5) continue;
      for (let i = 0; i < road.pts.length - 1; i++) {
        const a = road.pts[i], b = road.pts[i + 1];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 8) continue;
        const step = 20 + rand() * 10;
        const n = Math.floor(len / step);
        const nx = -(b[1] - a[1]) / (len || 1), ny = (b[0] - a[0]) / (len || 1);
        const off = road.w / 2 + 4 + rand() * 3;
        for (let k = 0; k < n; k++) {
          const t = (k + rand() * 0.6) / n;
          const px = a[0] + (b[0] - a[0]) * t, py = a[1] + (b[1] - a[1]) * t;
          if (rand() < 0.55) tryPlace(px + nx * off, py + ny * off, 1.0 + rand() * 0.4);
          if (rand() < 0.55) tryPlace(px - nx * off, py - ny * off, 1.0 + rand() * 0.4);
        }
      }
    }

    for (const lawn of MAP.lawns) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const [x, y] of lawn.pts) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      const count = Math.min(220, Math.floor((x1 - x0) * (y1 - y0) / 420));
      for (let i = 0; i < count; i++) {
        const x = x0 + rand() * (x1 - x0), y = y0 + rand() * (y1 - y0);
        if (!pointInPoly(x, y, lawn.pts)) continue;
        tryPlace(x, y, 1.05 + rand() * 0.45);
      }
    }

    for (const w of MAP.water) {
      for (let i = 0; i < 30; i++) {
        const p = w.pts[Math.floor(rand() * w.pts.length)];
        const a = rand() * Math.PI * 2;
        tryPlace(p[0] + Math.cos(a) * 9, p[1] + Math.sin(a) * 9, 1.1 + rand() * 0.4);
      }
    }

    trees.sort((a, b) => a.y - b.y);
    return trees;
  }

  /** 碰撞栅格：建筑按真实轮廓填充；水面挡人，但道路压过水面处（桥）可通行 */
  buildCollision(ignoreHidden = false) {
    const w = Math.floor(WORLD_W / CELL), h = Math.floor(WORLD_H / CELL);
    const grid = new Uint8Array(w * h);
    const toC = (m) => m * PPM / CELL;

    const layer = () => {
      const cvs = document.createElement('canvas');
      cvs.width = w; cvs.height = h;
      const c = cvs.getContext('2d');
      c.fillStyle = '#000'; c.fillRect(0, 0, w, h);
      c.fillStyle = '#fff';
      return { c, cvs };
    };
    const mask = (ctx) => {
      const img = ctx.getImageData(0, 0, w, h).data;
      const out = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) out[i] = img[i * 4] > 100 ? 1 : 0;
      return out;
    };

    // 1) 建筑
    const l1 = layer();
    for (const b of BUILDINGS) {
      if (!ignoreHidden && b.hidden) continue;
      const ring = b.ring;
      l1.c.beginPath();
      l1.c.moveTo(toC(ring[0][0]), toC(ring[0][1]));
      for (let i = 1; i < ring.length; i++) l1.c.lineTo(toC(ring[i][0]), toC(ring[i][1]));
      l1.c.closePath();
      l1.c.fill();
    }
    // 二校门的两根门柱（中间拱门可以走）
    for (const g of this.gates) {
      l1.c.fillRect(toC(g.x), toC(g.y), toC(g.x + 2.6) - toC(g.x), toC(g.y + g.h) - toC(g.y));
      l1.c.fillRect(toC(g.x + g.w - 2.6), toC(g.y), toC(g.x + g.w) - toC(g.x + g.w - 2.6), toC(g.y + g.h) - toC(g.y));
    }
    const solid = mask(l1.c);

    // 2) 水面
    const l2 = layer();
    for (const wt of MAP.water) {
      if (!ignoreHidden && wt.hidden) continue;
      l2.c.beginPath();
      l2.c.moveTo(toC(wt.pts[0][0]), toC(wt.pts[0][1]));
      for (let i = 1; i < wt.pts.length; i++) l2.c.lineTo(toC(wt.pts[i][0]), toC(wt.pts[i][1]));
      l2.c.closePath();
      l2.c.fill();
    }
    const water = mask(l2.c);

    // 3) 道路（桥）：把水面下被路覆盖的格子打开
    const l3 = layer();
    l3.c.strokeStyle = '#fff';
    l3.c.lineCap = 'round';
    l3.c.lineJoin = 'round';
    for (const r of MAP.roads) {
      if (!r.pts || r.pts.length < 2) continue;
      // 桥面比路面略宽，保证角色（半径 5px）能顺利过桥
      l3.c.lineWidth = Math.max(2.0, (r.w * PPM + 10) / CELL);
      l3.c.beginPath();
      l3.c.moveTo(toC(r.pts[0][0]), toC(r.pts[0][1]));
      for (let i = 1; i < r.pts.length; i++) l3.c.lineTo(toC(r.pts[i][0]), toC(r.pts[i][1]));
      l3.c.stroke();
    }
    const road = mask(l3.c);

    for (let i = 0; i < w * h; i++) {
      grid[i] = solid[i] || (water[i] && !road[i]) ? 1 : 0;
    }
    for (let x = 0; x < w; x++) { grid[x] = 1; grid[(h - 1) * w + x] = 1; }
    for (let y = 0; y < h; y++) { grid[y * w] = 1; grid[y * w + w - 1] = 1; }
    return { grid, w, h };
  }

  /** 生成专用：与运行时碰撞算法相同，但不受人工隐藏建筑/水面的影响 */
  propBlockedAt(px, py) {
    const cx = Math.floor(px / CELL), cy = Math.floor(py / CELL);
    const { grid, w, h } = this.propCollision;
    if (cx < 1 || cy < 1 || cx >= w - 1 || cy >= h - 1) return true;
    return grid[cy * w + cx] === 1;
  }

  blockedAt(px, py) {
    const cx = Math.floor(px / CELL), cy = Math.floor(py / CELL);
    const { grid, w, h } = this.collision;
    if (cx < 1 || cy < 1 || cx >= w - 1 || cy >= h - 1) return true;
    return grid[cy * w + cx] === 1;
  }

  /** 切换画质档位：清空分块缓存，下次绘制按新档位重画 */
  setDetail(level) {
    this.detail = Math.max(0, Math.min(2, level | 0));
    this.chunks.clear();
  }

  /** 圆形角色与格子的碰撞（采样 4 角 + 中心），并叠加自行车 / 长椅的碰撞箱 */
  canStand(px, py, r = 5) {
    const pts = [[0, 0], [-r, -r], [r, -r], [-r, r], [r, r], [0, -r], [0, r], [-r, 0], [r, 0]];
    for (const [dx, dy] of pts) if (this.blockedAt(px + dx, py + dy)) return false;
    if (this.propBlocked(px, py, r)) return false;
    return !this.treeBlocked(px, py, r);
  }

  /** 自行车 / 长椅 / 场景物的旋转包围盒碰撞 */
  propBlocked(px, py, r = 5) {
    const bx = Math.floor(px / 64), by = Math.floor(py / 64);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const list = this.propBuckets.get((bx + dx) + ',' + (by + dy));
        if (!list) continue;
        for (const p of list) {
          if (p.taken || p.hidden || !p.hl) continue;
          const ddx = px - p.x * PPM, ddy = py - p.y * PPM;
          if (Math.abs(ddx) > 40 || Math.abs(ddy) > 40) continue;
          const ca = Math.cos(-(p.ang || 0)), sa = Math.sin(-(p.ang || 0));
          const lx = ddx * ca - ddy * sa, ly = ddx * sa + ddy * ca;
          if (Math.abs(lx) < (p.hl || 13) + r && Math.abs(ly) < (p.hw || 4.5) + r) return true;
        }
      }
    }
    return false;
  }

  /** 找最近的可用物件（自行车 / 长椅），返回 { p, dist } */
  nearestProp(px, py, maxDist = 30) {
    const bx = Math.floor(px / 64), by = Math.floor(py / 64);
    let best = null, bd = maxDist;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const list = this.propBuckets.get((bx + dx) + ',' + (by + dy));
        if (!list) continue;
        for (const p of list) {
          if (p.taken || p.hidden) continue;
          if (p.kind !== 'bike' && p.kind !== 'bench' && !p.use) continue;
          const d = Math.hypot(px - p.x * PPM, py - p.y * PPM);
          if (d < bd) { bd = d; best = p; }
        }
      }
    }
    return best ? { p: best, dist: bd } : null;
  }

  /** 新增一个物件（下车时把车放在脚下） */
  addProp(p) {
    if (!p.id && p.kind === 'bike') p.id = 'bk' + (this.nextBikeId++);
    this.props.push(p);
    const k = Math.floor(p.x * PPM / 64) + ',' + Math.floor(p.y * PPM / 64);
    if (!this.propBuckets.has(k)) this.propBuckets.set(k, []);
    this.propBuckets.get(k).push(p);
    if (p.id) this.propsById.set(p.id, p);
    this.invalidateAt(p.x, p.y);
    return p;
  }

  /** 让某处所在的分块失效，下次渲染时重画（物件被骑走/放下时用） */
  invalidateAt(mx, my) {
    const cx = Math.floor(mx * PPM / CHUNK), cy = Math.floor(my * PPM / CHUNK);
    const keys = [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]];
    for (const [dx, dy] of keys) this.chunks.delete((cx + dx) + ',' + (cy + dy));
  }

  getChunk(cx, cy) {
    const key = cx + ',' + cy;
    const hit = this.chunks.get(key);
    if (hit) { this.chunks.delete(key); this.chunks.set(key, hit); return hit; }
    const cvs = document.createElement('canvas');
    cvs.width = CHUNK; cvs.height = CHUNK;
    const c = cvs.getContext('2d');
    c.imageSmoothingEnabled = false;
    this.drawChunk(c, cx, cy);
    this.chunks.set(key, cvs);
    const cap = this.detail === 0 ? 12 : MAX_CACHED;
    while (this.chunks.size > cap) {
      const oldest = this.chunks.keys().next().value;
      this.chunks.delete(oldest);
    }
    return cvs;
  }

  drawChunk(c, cx, cy) {
    const ox = -cx * CHUNK, oy = -cy * CHUNK;
    c.save();
    c.translate(ox, oy);

    // ---- 草地底色 + 噪点 ----
    const gx0 = cx * CHUNK, gy0 = cy * CHUNK;
    c.fillStyle = SURFACE.grass;
    c.fillRect(gx0, gy0, CHUNK, CHUNK);
    // 大块修剪纹（斜向条带，模拟草坪机推过的痕迹）
    for (let y = gy0; y < gy0 + CHUNK; y += 48) {
      for (let x = gx0; x < gx0 + CHUNK; x += 48) {
        if (((x / 48 + y / 48) & 1) === 0) {
          c.fillStyle = 'rgba(255,255,255,.022)';
          c.fillRect(x, y, 48, 48);
        }
      }
    }
    for (let y = gy0; y < gy0 + CHUNK; y += 4) {
      for (let x = gx0; x < gx0 + CHUNK; x += 4) {
        const r = hash2(x, y);
        if (r < 0.10) { c.fillStyle = SURFACE.grassDark; c.fillRect(x, y, 3, 2); }
        else if (r > 0.93) { c.fillStyle = SURFACE.grassLight; c.fillRect(x, y, 2, 2); }
        // 细草丝：让大片草地不那么平
        else if (r > 0.70 && r < 0.76) {
          c.fillStyle = 'rgba(96,158,80,.45)';
          c.fillRect(x, y - 1, 1, 2);
        }
      }
    }
    // 零星小野花：铺在裸草地上，密度很低但能打散色块
    for (let y = gy0; y < gy0 + CHUNK; y += 16) {
      for (let x = gx0; x < gx0 + CHUNK; x += 16) {
        const r = hash2(x * 3 + 11, y * 7 + 5);
        if (r > 0.955) {
          c.fillStyle = r > 0.988 ? 'rgba(246,225,120,.85)' : 'rgba(240,238,228,.8)';
          c.fillRect(x + 6, y + 5, 1.6, 1.6);
        }
      }
    }

    // 草地色块：大尺度的深浅斑块，避免整片一个绿
    for (let py = Math.floor(gy0 / 96) * 96; py < gy0 + CHUNK; py += 96) {
      for (let px = Math.floor(gx0 / 96) * 96; px < gx0 + CHUNK; px += 96) {
        const hv = hash2(Math.floor(px / 96) * 13, Math.floor(py / 96) * 7);
        if (hv > 0.58) continue;
        c.fillStyle = hv > 0.3 ? 'rgba(152,190,124,.13)' : 'rgba(112,158,96,.12)';
        c.fillRect(px, py, 96, 96);
      }
    }

    // ---- 铺装（建筑周边地砖 / 门前广场）----
    this.drawPaving(c, gx0, gy0);


    // ---- 草坪 ----
    for (const lawn of MAP.lawns) {
      if (lawn.hidden) continue;
      polyPath(c, lawn.pts);
      c.fillStyle = '#88c473';
      c.fill();
      c.save(); polyPath(c, lawn.pts); c.clip();
      const bb = polyBBox(lawn.pts);
      for (let y = bb.y0; y < bb.y1; y += 5) {
        for (let x = bb.x0; x < bb.x1; x += 5) {
          const r = hash2(x * 7, y * 3);
          if (r < 0.25) { c.fillStyle = 'rgba(105,168,88,.55)'; c.fillRect(M(x), M(y), 2, 2); }
          else if (r > 0.80 && r < 0.90) {
            c.fillStyle = 'rgba(92,152,76,.55)';
            c.fillRect(M(x), M(y) - 1, 1.6, 3);
          }
        }
      }
      // 零星花丛
      for (let y = bb.y0; y < bb.y1; y += 5) {
        for (let x = bb.x0; x < bb.x1; x += 5) {
          const r = hash2(x * 13, y * 17);
          if (r > 0.9) {
            const colors = ['#f2d45c', '#f0a6b8', '#f4f0e2', '#e88c8c'];
            c.fillStyle = colors[Math.floor(r * 1000) % colors.length];
            c.fillRect(M(x), M(y), 2.6, 2.6);
          }
        }
      }
      c.restore();
      // 草坪边缘
      polyPath(c, lawn.pts);
      c.strokeStyle = 'rgba(74,128,74,.35)';
      c.lineWidth = 2;
      c.stroke();
    }

    // ---- 运动场地（篮球场 / 网球场 / 排球场 …）----
    for (const g of (MAP.grounds || [])) {
      if (g.hidden) continue;
      const bb = polyBBox(g.pts);
      if (bb.x1 * PPM < gx0 - 20 || bb.x0 * PPM > gx0 + CHUNK + 20) continue;
      if (bb.y1 * PPM < gy0 - 20 || bb.y0 * PPM > gy0 + CHUNK + 20) continue;
      polyPath(c, g.pts);
      c.fillStyle = '#e6da5f';
      c.fill();
      c.save(); polyPath(c, g.pts); c.clip();
      c.strokeStyle = 'rgba(255,255,255,.55)';
      c.lineWidth = 1.2;
      const wM = bb.x1 - bb.x0, hM = bb.y1 - bb.y0;
      if (wM > 12 && hM > 12) {
        c.beginPath();
        c.moveTo(M(bb.x0), M((bb.y0 + bb.y1) / 2));
        c.lineTo(M(bb.x1), M((bb.y0 + bb.y1) / 2));
        c.stroke();
      }
      c.restore();
      polyPath(c, g.pts);
      c.strokeStyle = 'rgba(186,176,66,.55)';
      c.lineWidth = 1.4;
      c.stroke();
    }

    // ---- 操场 ----
    for (const t of MAP.tracks) this.drawTrack(c, t);

    // ---- 广场 ----
    for (const p of MAP.plazas) {
      polyPath(c, p.pts);
      c.fillStyle = SURFACE.plaza;
      c.fill();
      c.save(); polyPath(c, p.pts); c.clip();
      const bb = polyBBox(p.pts);
      // 1m 石板 + 4m 大分格
      c.strokeStyle = 'rgba(160,145,115,.13)';
      c.lineWidth = 1;
      for (let y = bb.y0; y < bb.y1; y += 1) {
        c.beginPath(); c.moveTo(M(bb.x0), M(y)); c.lineTo(M(bb.x1), M(y)); c.stroke();
      }
      for (let x = bb.x0; x < bb.x1; x += 1) {
        c.beginPath(); c.moveTo(M(x), M(bb.y0)); c.lineTo(M(x), M(bb.y1)); c.stroke();
      }
      c.strokeStyle = 'rgba(140,125,98,.35)';
      for (let y = bb.y0; y < bb.y1; y += 4) {
        c.beginPath(); c.moveTo(M(bb.x0), M(y)); c.lineTo(M(bb.x1), M(y)); c.stroke();
      }
      for (let x = bb.x0; x < bb.x1; x += 4) {
        c.beginPath(); c.moveTo(M(x), M(bb.y0)); c.lineTo(M(x), M(bb.y1)); c.stroke();
      }
      // 随机深浅石板
      for (let y = bb.y0; y < bb.y1; y += 1) {
        for (let x = bb.x0; x < bb.x1; x += 1) {
          if (hash2(Math.floor(x * 3), Math.floor(y * 3)) > 0.88) {
            c.fillStyle = 'rgba(255,255,255,.10)';
            c.fillRect(M(x), M(y), M(1), M(1));
          }
        }
      }
      c.restore();
    }

    // ---- 水面 ----
    for (const wt of MAP.water) {
      polyPath(c, wt.pts);
      c.fillStyle = SURFACE.water;
      c.fill();
      c.save();
      polyPath(c, wt.pts); c.clip();
      // 波纹
      const bb = polyBBox(wt.pts);
      c.strokeStyle = 'rgba(190,235,250,.35)';
      c.lineWidth = 1;
      for (let y = bb.y0; y < bb.y1; y += 7) {
        c.beginPath();
        for (let x = bb.x0; x <= bb.x1; x += 6) {
          const yy = M(y) + Math.sin((x + y) * 0.7) * 1.6;
          if (x === bb.x0) c.moveTo(M(x), yy); else c.lineTo(M(x), yy);
        }
        c.stroke();
      }
      c.restore();
      // 岸线
      polyPath(c, wt.pts);
      c.strokeStyle = '#cfe3d2';
      c.lineWidth = 2.5;
      c.stroke();
      polyPath(c, wt.pts);
      c.strokeStyle = 'rgba(60,90,70,.25)';
      c.lineWidth = 1;
      c.stroke();
    }

    // ---- 道路（分 5 遍画，路口沥青连续，不会互相切断）----
    for (const pass of ['sidewalk', 'kerb', 'edge', 'fill', 'marks']) this.roadPass(c, pass, gx0, gy0);

    // ---- 桥：跨水路段补桥面铺装与栏杆 ----
    for (const br of this.bridges) {
      const minx = Math.min(br.ax, br.bx) * PPM, maxx = Math.max(br.ax, br.bx) * PPM;
      const miny = Math.min(br.ay, br.by) * PPM, maxy = Math.max(br.ay, br.by) * PPM;
      if (maxx < gx0 - 24 || minx > gx0 + CHUNK + 24) continue;
      if (maxy < gy0 - 24 || miny > gy0 + CHUNK + 24) continue;
      this.drawBridge(c, br);
    }

    // ---- 建筑 ----
    for (const b of BUILDINGS) {
      if (b.hidden) continue;
      const r = buildingRect(b);
      if (r.x1 + 40 < gx0 || r.x0 - 40 > gx0 + CHUNK || r.y1 + 80 < gy0 || r.y0 - 80 > gy0 + CHUNK) continue;
      this.drawBuilding(c, b);
    }

    // ---- 地标门（二校门）与横幅/告示牌 ----
    // 已移到动态层与树、角色一起按 Y 排序，避免树冠永远盖住门与横幅；
    // 也便于人物穿过门时把门上身虚化（碰撞仍在 collision 栅格，不受影响）。

    // ---- 小物件 ----
    for (let by = Math.floor(gy0 / 64) - 1; by <= Math.floor((gy0 + CHUNK) / 64) + 1; by++) {
      for (let bx = Math.floor(gx0 / 64) - 1; bx <= Math.floor((gx0 + CHUNK) / 64) + 1; bx++) {
        const list = this.propBuckets.get(bx + ',' + by);
        if (!list) continue;
        for (const p of list) {
          if (p.taken || p.hidden) continue;
          // 高物件移入动态层排序；矮物件留在静态块缓存
          if (p.kind === 'banner' || p.kind === 'board') continue;
          // 注意：不要按画质隐藏场景物，否则低画质玩家会"看不到"别人看得到的花草
          this.drawProp(c, p);
        }
      }
    }

    c.restore();
  }

  drawTrack(c, t) {
    const x = M(t.x), y = M(t.y), w = M(t.w), h = M(t.h);
    const r = Math.min(w, h) * 0.28;
    c.fillStyle = SURFACE.track;
    roundRect(c, x, y, w, h, r); c.fill();
    // 跑道分道线
    c.strokeStyle = 'rgba(255,255,255,.35)';
    c.lineWidth = 1;
    for (let i = 1; i <= 5; i++) {
      const pad = (Math.min(w, h) * 0.5 / 6) * i + 2;
      roundRect(c, x + pad * 0.9, y + pad, w - pad * 1.8, h - pad * 2, Math.max(2, r - pad));
      c.stroke();
    }
    // 内场
    const pad = Math.min(w, h) * 0.36;
    c.fillStyle = SURFACE.infield;
    roundRect(c, x + pad * 1.1, y + pad, w - pad * 2.2, h - pad * 2, Math.max(3, r - pad));
    c.fill();
    // 跑道纹理
    c.save();
    roundRect(c, x, y, w, h, r); c.clip();
    c.strokeStyle = 'rgba(150,70,70,.20)';
    for (let i = 0; i < w; i += 3) {
      c.beginPath(); c.moveTo(x + i, y); c.lineTo(x + i, y + h); c.stroke();
    }
    c.restore();
  }

  /**
   * 道路：一次性预处理成像素点 + 包围盒，并按端点去重。
   * 画的时候分 5 遍（人行道 → 路缘 → 白边 → 沥青 → 标线），
   * 这样两条路相交时沥青始终连续，不会出现"人行道横穿马路"的交错。
   */
  buildRoads() {
    const seen = new Set();
    const out = [];
    for (const r of MAP.roads) {
      const a = r.pts[0], b = r.pts[r.pts.length - 1];
      const wq = Math.round(r.w * 10);
      const k1 = `${Math.round(a[0])},${Math.round(a[1])},${Math.round(b[0])},${Math.round(b[1])},${wq}`;
      const k2 = `${Math.round(b[0])},${Math.round(b[1])},${Math.round(a[0])},${Math.round(a[1])},${wq}`;
      if (seen.has(k1) || seen.has(k2)) continue;   // 重复的路只画一次
      seen.add(k1); seen.add(k2);
      const px = r.pts.map((p) => [p[0] * PPM, p[1] * PPM]);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of px) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
      out.push({
        kind: r.kind, wpx: r.w * PPM, px, hidden: !!r.hidden,
        bb: { x0, y0, x1, y1 },
        tint: (hash2(Math.round(a[0] * 3), Math.round(a[1] * 3)) - 0.5) * 14,
      });
    }
    this.roadBBoxes = out;
    return out;
  }

  /** 画一遍道路的某一层 */
  roadPass(c, pass, gx0, gy0) {
    const pad = 48;
    c.lineJoin = 'round';
    c.lineCap = pass === 'kerb' || pass === 'fill' ? 'butt' : 'round';
    for (const r of this.roads) {
      const bb = r.bb;
      if (bb.x1 < gx0 - pad || bb.x0 > gx0 + CHUNK + pad) continue;
      if (bb.y1 < gy0 - pad || bb.y0 > gy0 + CHUNK + pad) continue;
      if (r.hidden) continue;
      const w = r.wpx;
      let width = 0, color = null;
      if (r.kind === 'plaza') {
        // 广场 / 大铺装：只在 fill 这一遍平涂，不加路缘和标线
        if (pass !== 'fill') continue;
        width = w;
        color = shade('#ddd8cd', r.tint * 0.5);
      } else if (pass === 'sidewalk') {
        if (r.kind === 'path') { width = w + 2; color = '#b3a488'; }
        else if (r.kind === 'main') { width = w + 13; color = '#c6c1b2'; }
        else { width = w + 9; color = '#bcb7a8'; }
      } else if (pass === 'kerb') {
        if (r.kind === 'path') continue;
        width = r.kind === 'main' ? w + 6 : w + 4;
        color = '#8d8a82';
      } else if (pass === 'edge') {
        if (r.kind === 'path') continue;
        width = w + 1;
        color = 'rgba(253,251,244,.6)';
      } else if (pass === 'fill') {
        if (r.kind === 'path') { width = w; color = shade(SURFACE.path, r.tint * 0.7); }
        else if (r.kind === 'main') { width = w - 4; color = shade('#c9c5bc', r.tint + 3); }
        else { width = w - 4; color = shade('#c3bfb6', r.tint); }
      } else {
        // 标线
        if (r.kind === 'path') { width = 1; color = 'rgba(122,106,80,.3)'; c.setLineDash([5, 11]); }
        else { if (w < 30) continue; width = Math.max(1, w * 0.045); color = 'rgba(255,253,240,.42)'; c.setLineDash([13, 15]); }
      }
      c.beginPath();
      c.moveTo(r.px[0][0], r.px[0][1]);
      for (let i = 1; i < r.px.length; i++) c.lineTo(r.px[i][0], r.px[i][1]);
      c.lineWidth = width;
      c.strokeStyle = color;
      c.stroke();
      if (pass === 'marks') c.setLineDash([]);
    }
    c.setLineDash([]);
  }

  /** 按 OSM 真实轮廓绘制建筑（平顶 + 高度拉伸） */
  traceRing(c, ring, dx = 0, dy = 0) {
    c.moveTo(M(ring[0][0]) + dx, M(ring[0][1]) + dy);
    for (let i = 1; i < ring.length; i++) c.lineTo(M(ring[i][0]) + dx, M(ring[i][1]) + dy);
    c.closePath();
  }

  /** 屋顶相对地面的抬高像素（楼层越高越高） */
  roofLift(b) {
    return Math.max(7, Math.min(48, 6 + (b.levels || 2) * 5));
  }

  /** upperOnly=true 时跳过贴地投影与入口，只重画 2 层以上的立面/屋顶（供半透明遮挡） */
  drawBuilding(c, b, upperOnly = false) {
    const ring = b.ring;
    const roof = roofOf(b.kind, b.levels, b.cls);
    const hgt = this.roofLift(b);
    const x = M(b.x), y = M(b.y), w = M(b.w), h = M(b.h);

    if (!upperOnly) {
      // 投影
      c.fillStyle = 'rgba(40,50,44,.20)';
      c.beginPath(); this.traceRing(c, ring, 5, 7); c.fill();

      // 墙体（沿轮廓的立面）
      c.fillStyle = shade(roof.top, -38);
      c.beginPath(); this.traceRing(c, ring, 0, 0); c.fill();
      c.strokeStyle = 'rgba(32,38,32,.28)';
      c.lineWidth = 1;
      c.beginPath(); this.traceRing(c, ring, 0, 0); c.stroke();
    }

    // 立面：按建筑哈希选三种窗型 + 基座，避免所有楼长得一样
    const st = hash2(Math.round(b.cx * 3.1) + 7, Math.round(b.cy * 5.7) + 3);
    const winStyle = st < 0.34 ? 'ribbon' : st < 0.67 ? 'grid' : 'strip';
    const glass = st < 0.5 ? 'rgba(52,66,84,.62)' : 'rgba(72,86,96,.5)';
    for (let i = 0; i < ring.length; i++) {
      const [ax, ay] = ring[i];
      const [bx2, by2] = ring[(i + 1) % ring.length];
      const dy = by2 - ay;
      if (Math.abs(bx2 - ax) < Math.abs(dy) * 1.2) continue;
      if ((ay + by2) / 2 < b.cy) continue;
      const len = Math.hypot(bx2 - ax, dy);
      if (len < 6) continue;
      const px1 = M(ax), py1 = M(ay), px2 = M(bx2), py2 = M(by2);
      const rows = hgt >= 30 ? 3 : hgt >= 16 ? 2 : 1;
      const rowY = (r) => hgt * (rows === 1 ? 0.55 : rows === 2 ? 0.3 + r * 0.42 : 0.22 + r * 0.28);

      // 首层基座（有些楼有，有些没有）
      if (st > 0.42) {
        c.strokeStyle = 'rgba(28,32,36,.20)';
        c.lineWidth = Math.max(2.5, hgt * 0.18);
        c.beginPath();
        c.moveTo(px1, py1 - hgt * 0.1);
        c.lineTo(px2, py2 - hgt * 0.1);
        c.stroke();
      }

      if (winStyle === 'ribbon') {
        // 横向带窗
        for (let r = 0; r < rows; r++) {
          const ry = rowY(r);
          c.strokeStyle = glass;
          c.lineWidth = Math.max(2, Math.min(3.6, hgt * 0.15));
          c.beginPath(); c.moveTo(px1 + 1, py1 - ry); c.lineTo(px2 - 1, py2 - ry); c.stroke();
          const n = Math.max(2, Math.floor(len / 10));
          c.strokeStyle = 'rgba(214,208,194,.34)';
          c.lineWidth = 1;
          for (let k = 1; k < n; k++) {
            const t = k / n;
            const mx = px1 + (px2 - px1) * t, my = py1 + (py2 - py1) * t - ry;
            c.beginPath(); c.moveTo(mx, my - hgt * 0.075); c.lineTo(mx, my + hgt * 0.075); c.stroke();
          }
        }
      } else if (winStyle === 'strip') {
        // 竖条窗
        const n = Math.max(2, Math.floor(len / 7));
        for (let r = 0; r < rows; r++) {
          const ry = rowY(r);
          for (let k = 0; k < n; k++) {
            const t = (k + 0.5) / n;
            const wx = px1 + (px2 - px1) * t, wy = py1 + (py2 - py1) * t;
            const lit = hash2(Math.floor(wx * 0.5) + r * 31, Math.floor(wy * 0.5)) > 0.9;
            c.fillStyle = lit ? 'rgba(246,228,168,.9)' : glass;
            c.fillRect(wx - 1.1, wy - ry - hgt * 0.13, 2.2, hgt * 0.24);
          }
        }
      } else {
        // 网格窗
        const cols = Math.max(1, Math.floor(len / 6));
        const wWin = Math.min(4.2, (len / cols) * 0.62);
        for (let r = 0; r < rows; r++) {
          const ry = rowY(r);
          for (let k = 0; k < cols; k++) {
            const t = (k + 0.5) / cols;
            const wx = px1 + (px2 - px1) * t;
            const wy = py1 + (py2 - py1) * t - ry;
            const lit = hash2(Math.floor(wx * 0.5) + r * 31, Math.floor(wy * 0.5)) > 0.86;
            c.fillStyle = lit ? 'rgba(246,228,168,.9)' : glass;
            c.fillRect(wx - wWin / 2, wy - 1.5, wWin, 3);
          }
        }
      }

      // 墙脚
      c.strokeStyle = 'rgba(28,32,28,.20)';
      c.lineWidth = 1.5;
      c.beginPath(); c.moveTo(px1, py1); c.lineTo(px2, py2); c.stroke();
    }

    // 屋顶（整体上移，形成高度感；每栋略微调色，避免一片死板）
    const tint = (parseInt(String(b.id).replace(/\D/g, '') || '0', 10) % 17 - 8) * 0.9;
    c.fillStyle = shade(roof.top, tint);
    c.beginPath(); this.traceRing(c, ring, 0, -hgt); c.fill();

    // 屋顶纹理
    c.save();
    c.beginPath(); this.traceRing(c, ring, 0, -hgt); c.clip();
    const dots = Math.min(90, Math.floor(b.area / 25));
    for (let i = 0; i < dots; i++) {
      const px = x + hash2(i * 13 + Math.floor(b.x), Math.floor(b.y)) * w;
      const py = y - hgt + hash2(Math.floor(b.x), i * 17 + Math.floor(b.y)) * h;
      c.fillStyle = hash2(i, Math.floor(b.x + b.y)) > 0.5 ? 'rgba(255,255,255,.07)' : 'rgba(0,0,0,.06)';
      c.fillRect(px, py, 2, 2);
    }
    // 屋面分缝（大屋顶才有）
    if (b.area > 1200) {
      c.strokeStyle = 'rgba(0,0,0,.10)';
      c.lineWidth = 1.5;
      for (let gy = y - hgt + 24; gy < y - hgt + h; gy += 34) {
        c.beginPath(); c.moveTo(x, gy); c.lineTo(x + w, gy); c.stroke();
      }
    }
    c.restore();

    // 屋顶轮廓 + 檐口
    c.strokeStyle = 'rgba(38,40,44,.42)';
    c.lineWidth = 1;
    c.beginPath(); this.traceRing(c, ring, 0, -hgt); c.stroke();
    c.strokeStyle = 'rgba(255,255,255,.22)';
    c.beginPath(); this.traceRing(c, ring, 0, -hgt + 1); c.stroke();

    // 层高：坡屋顶（礼堂 / 图书馆 / 宿舍 / 食堂 / 体育馆）—— 屋檐带 + 坡面 + 屋脊
    // 凹多边形/环形建筑不做坡屋顶（insetRing 会翻折穿模），走平顶
    const simple = isSimpleBuilding(b);
    const pitched = simple && PITCHED[b.kind] && b.area > 180 && b.w < 110 && b.h < 110;
    if (pitched) {
      // 屋檐带（斜面下缘，压暗）
      c.fillStyle = shade(roof.top, -16);
      c.beginPath(); this.traceRing(c, ring, 0, -hgt); c.fill();

      const r1 = insetRing(ring, 0.34);
      c.fillStyle = shade(roof.top, 6);
      c.beginPath(); this.traceRing(c, r1, 0, -hgt - 4); c.fill();

      const r2 = insetRing(ring, 0.58);
      c.fillStyle = shade(roof.top, 20);
      c.beginPath(); this.traceRing(c, r2, 0, -hgt - 7); c.fill();
      c.strokeStyle = 'rgba(255,255,255,.28)';
      c.lineWidth = 1.5;
      c.beginPath(); this.traceRing(c, r2, 0, -hgt - 7); c.stroke();

      // 斜脊：外角连到内角，读起来才是坡面而不是台阶
      c.strokeStyle = 'rgba(44,38,30,.16)';
      c.lineWidth = 1;
      for (let i = 0; i < ring.length; i++) {
        c.beginPath();
        c.moveTo(M(ring[i][0]), M(ring[i][1]) - hgt);
        c.lineTo(M(r2[i][0]), M(r2[i][1]) - hgt - 7);
        c.stroke();
      }
    } else if (simple) {
      // 女儿墙：内缩一圈亮边 + 一圈内阴影，屋顶就有"厚度"了
      const rp = insetRing(ring, 0.045);
      c.strokeStyle = shade(roof.top, 40);
      c.lineWidth = 2;
      c.beginPath(); this.traceRing(c, rp, 0, -hgt - 1); c.stroke();
      c.strokeStyle = 'rgba(28,32,34,.22)';
      c.lineWidth = 1;
      c.beginPath(); this.traceRing(c, rp, 0, -hgt + 1); c.stroke();
    } else {
      // 凹多边形 / 环形建筑：只沿原轮廓描一圈亮边，不做内缩（避免翻折）
      c.strokeStyle = shade(roof.top, 40);
      c.lineWidth = 2;
      c.beginPath(); this.traceRing(c, ring, 0, -hgt - 1); c.stroke();
      c.strokeStyle = 'rgba(28,32,34,.20)';
      c.lineWidth = 1;
      c.beginPath(); this.traceRing(c, ring, 0, -hgt + 1); c.stroke();
    }

    // 屋面设备：水箱 / 楼梯间 / 空调机组（只在简单形状上放，凹/环形楼跳过）
    if (b.area > 400 && !pitched && simple) {
      const n = Math.min(3, Math.floor(b.area / 1400) + 1);
      for (let i = 0; i < n; i++) {
        const ux = x + 6 + hash2(i + 3, Math.floor(b.x)) * Math.max(2, w - 16);
        const uy = y - hgt + 6 + hash2(Math.floor(b.y), i + 5) * Math.max(2, h - 16);
        const uw = 5 + hash2(i, i) * 5, uh = 4 + hash2(i, i + 1) * 4;
        c.fillStyle = 'rgba(30,36,42,.18)';
        c.fillRect(ux + 2, uy + 2, uw, uh);
        c.fillStyle = '#9aa2ac';
        c.fillRect(ux, uy, uw, uh);
        c.fillStyle = 'rgba(255,255,255,.35)';
        c.fillRect(ux, uy, uw, 1.5);
      }
    }
    if (b.area > 900 && simple) {
      // 楼梯间（出屋面小方盒）
      const sx = x + 8 + hash2(Math.floor(b.x), 7) * Math.max(2, w * 0.4);
      const sy = y - hgt + 8 + hash2(11, Math.floor(b.y)) * Math.max(2, h * 0.4);
      c.fillStyle = 'rgba(30,36,42,.20)';
      c.fillRect(sx + 2.5, sy + 2.5, 11, 9);
      c.fillStyle = shade(roof.top, -8);
      c.fillRect(sx, sy, 11, 9);
      c.fillStyle = shade(roof.top, 26);
      c.fillRect(sx, sy, 11, 2.5);
      // 水箱
      const tx = x + w * 0.62 + hash2(3, Math.floor(b.x)) * 6;
      const ty = y - hgt + h * 0.34;
      c.fillStyle = 'rgba(30,36,42,.20)';
      c.beginPath(); c.ellipse(tx + 2, ty + 2, 4.5, 3.5, 0, 0, 7); c.fill();
      c.fillStyle = '#b3bac2';
      c.beginPath(); c.ellipse(tx, ty, 4.5, 3.5, 0, 0, 7); c.fill();
      c.fillStyle = '#d3d8dd';
      c.beginPath(); c.ellipse(tx, ty - 1, 3, 2.2, 0, 0, 7); c.fill();
    }

    // 入口（南侧）
    if (!upperOnly) {
      const dw = Math.min(12, w * 0.16);
      c.fillStyle = 'rgba(32,30,26,.6)';
      c.fillRect(x + w / 2 - dw / 2, y + h - 4, dw, 4);
    }
  }

  /** 二校门：白色三拱门 + 灰瓦顶 + 匾额；alpha<1 时虚化，供人物穿过时遮挡 */
  drawGate(c, b, alpha = 1) {
    const faded = alpha < 1;
    if (faded) { c.save(); c.globalAlpha = alpha; }
    const x = M(b.x), y = M(b.y), w = M(b.w), h = M(b.h);
    const wallH = 54;
    const baseY = y + h;

    // 地面投影 + 台基
    c.fillStyle = 'rgba(30,40,35,.22)';
    c.fillRect(x + 5, baseY - 4, w, 9);
    c.fillStyle = '#cfc7b4';
    c.fillRect(x - 5, baseY, w + 10, 5);
    c.fillStyle = '#bdb5a0';
    c.fillRect(x - 5, baseY + 4, w + 10, 2);

    // 墙体
    c.fillStyle = '#eae5d8';
    c.fillRect(x, baseY - wallH, w, wallH);
    c.fillStyle = 'rgba(255,255,255,.55)';
    c.fillRect(x, baseY - wallH, w, 2);
    // 石缝
    c.strokeStyle = 'rgba(150,140,120,.22)';
    c.lineWidth = 1;
    for (let i = 0; i < wallH; i += 7) {
      c.beginPath(); c.moveTo(x, baseY - wallH + i); c.lineTo(x + w, baseY - wallH + i); c.stroke();
    }

    // 三个拱门（中间宽）
    const specs = [
      { cx: x + w * 0.2, aw: w * 0.22, ah: wallH * 0.56 },
      { cx: x + w * 0.5, aw: w * 0.3, ah: wallH * 0.68 },
      { cx: x + w * 0.8, aw: w * 0.22, ah: wallH * 0.56 },
    ];
    for (const s of specs) {
      const ax = s.cx - s.aw / 2;
      c.fillStyle = '#4a4238';
      c.beginPath();
      c.moveTo(ax, baseY);
      c.lineTo(ax, baseY - s.ah + s.aw / 2);
      c.arc(s.cx, baseY - s.ah + s.aw / 2, s.aw / 2, Math.PI, 0);
      c.lineTo(ax + s.aw, baseY);
      c.closePath(); c.fill();
      // 拱券石
      c.strokeStyle = 'rgba(220,212,192,.5)';
      c.lineWidth = 1.5;
      c.beginPath();
      c.arc(s.cx, baseY - s.ah + s.aw / 2, s.aw / 2 + 1.5, Math.PI, 0);
      c.stroke();
    }

    // 匾额
    c.fillStyle = '#8f6a4a';
    c.fillRect(x + w / 2 - 11, baseY - wallH + 5, 22, 8);
    c.fillStyle = '#eadfc4';
    c.fillRect(x + w / 2 - 9, baseY - wallH + 6.5, 18, 5);

    // 瓦顶
    const roofH = 17;
    const ry = baseY - wallH - roofH;
    c.fillStyle = '#6b6861';
    c.fillRect(x - 7, ry, w + 14, roofH);
    c.fillStyle = '#7d7a72';
    c.fillRect(x - 7, ry, w + 14, 4);
    // 瓦楞
    c.strokeStyle = 'rgba(0,0,0,.18)';
    c.lineWidth = 1;
    for (let i = 2; i < w + 14; i += 5) {
      c.beginPath(); c.moveTo(x - 7 + i, ry); c.lineTo(x - 7 + i, ry + roofH); c.stroke();
    }
    // 檐口阴影
    c.fillStyle = 'rgba(0,0,0,.25)';
    c.fillRect(x - 7, ry + roofH - 2, w + 14, 2);
    // 翘角
    c.fillStyle = '#5d5a53';
    c.fillRect(x - 11, ry - 3, 7, 7);
    c.fillRect(x + w + 4, ry - 3, 7, 7);
    c.fillStyle = '#4e4b45';
    c.fillRect(x - 13, ry - 5, 5, 4);
    c.fillRect(x + w + 8, ry - 5, 5, 4);
    if (faded) c.restore();
  }

  /** 校门：门柱 + 横梁 + 匾额 */
  drawGate2(c, b) {
    const x = M(b.x), y = M(b.y), w = M(b.w), h = M(b.h);
    const vertical = b.orient === 'v';
    c.fillStyle = 'rgba(38,48,40,.20)';
    c.fillRect(x + 4, y + 5, w, h);
    if (vertical) {
      // 东西向的门：门洞朝东西，柱子南北各一
      c.fillStyle = '#ddd7c8';
      c.fillRect(x, y, w * 0.3, h);
      c.fillRect(x + w * 0.7, y, w * 0.3, h);
      c.fillStyle = '#b8b1a0';
      c.fillRect(x, y, w * 0.3, 3);
      c.fillRect(x + w * 0.7, y, w * 0.3, 3);
      c.fillStyle = 'rgba(40,36,30,.55)';
      c.fillRect(x + w * 0.3, y + 3, w * 0.4, h - 3);
    } else {
      // 南北向的门：柱子东西各一，中间是门洞
      c.fillStyle = '#ddd7c8';
      c.fillRect(x, y, w, h * 0.26);
      c.fillRect(x, y + h * 0.74, w, h * 0.26);
      c.fillStyle = '#b8b1a0';
      c.fillRect(x, y, w, 3);
      c.fillStyle = 'rgba(40,36,30,.5)';
      c.fillRect(x + 3, y + h * 0.26, w - 6, h * 0.48);
      // 匾额
      c.fillStyle = '#8c6a48';
      c.fillRect(x + w / 2 - 8, y + 2, 16, 5);
      c.fillStyle = '#eadfc4';
      c.fillRect(x + w / 2 - 6, y + 3, 12, 3);
    }
  }

  /** 大礼堂：坡屋顶 + 绿色穹顶鼓座 + 门廊柱 */
  drawDome(c, b) {
    const x = M(b.x), y = M(b.y), w = M(b.w), h = M(b.h);
    const hgt = 46;
    const roofY = y - hgt;

    // 投影
    c.fillStyle = 'rgba(38,48,40,.22)';
    c.fillRect(x + 7, roofY + 9, w, h);

    // 屋顶
    c.fillStyle = '#6f7c73';
    c.fillRect(x, roofY, w, h);
    c.save();
    c.beginPath(); c.rect(x, roofY, w, h); c.clip();
    c.strokeStyle = 'rgba(0,0,0,.12)';
    c.lineWidth = 1;
    for (let i = 3; i < h; i += 7) {
      c.beginPath(); c.moveTo(x, roofY + i); c.lineTo(x + w, roofY + i); c.stroke();
    }
    for (let i = 0; i < 220; i++) {
      const px = x + hash2(i, Math.floor(b.x)) * w;
      const py = roofY + hash2(Math.floor(b.y), i) * h;
      c.fillStyle = 'rgba(255,255,255,.07)';
      c.fillRect(px, py, 2, 1);
    }
    c.restore();

    // 鼓座
    const cx = x + w / 2, cy = roofY + h * 0.46;
    const drx = w * 0.23, dry = h * 0.13;
    c.fillStyle = 'rgba(30,40,35,.18)';
    c.beginPath(); c.ellipse(cx + 3, cy + 4, drx, dry, 0, 0, 7); c.fill();
    c.fillStyle = '#b6ab92';
    c.beginPath(); c.ellipse(cx, cy, drx, dry, 0, 0, 7); c.fill();
    // 柱廊小柱
    c.fillStyle = 'rgba(90,80,62,.45)';
    for (let i = -3; i <= 3; i++) {
      const a = i * 0.28;
      c.fillRect(cx + Math.sin(a) * drx * 0.92 - 1, cy - dry * 0.35, 2, dry * 0.9);
    }

    // 穹顶
    c.fillStyle = '#5f8f78';
    c.beginPath();
    c.ellipse(cx, cy - dry * 0.25, drx * 0.95, dry * 1.15, 0, Math.PI, 0);
    c.fill();
    c.fillStyle = '#7aa98e';
    c.beginPath();
    c.ellipse(cx - drx * 0.2, cy - dry * 0.45, drx * 0.55, dry * 0.75, 0, Math.PI, 0);
    c.fill();
    // 顶尖
    c.fillStyle = '#c9b071';
    c.fillRect(cx - 1, cy - dry * 1.5, 2, 8);
    c.beginPath(); c.arc(cx, cy - dry * 1.55, 2.5, 0, 7); c.fill();

    // 立面
    const fy = y + h - hgt;
    c.fillStyle = '#a85a43';
    c.fillRect(x, fy, w, hgt);
    c.save();
    c.beginPath(); c.rect(x, fy, w, hgt); c.clip();
    c.strokeStyle = 'rgba(70,35,26,.20)';
    for (let i = 0; i < hgt; i += 4) {
      c.beginPath(); c.moveTo(x, fy + i); c.lineTo(x + w, fy + i); c.stroke();
    }
    c.restore();
    c.fillStyle = 'rgba(0,0,0,.16)';
    c.fillRect(x, y + h - 3, w, 3);

    // 门廊
    const pw = w * 0.66, px = x + (w - pw) / 2;
    c.fillStyle = 'rgba(30,25,20,.20)';
    c.fillRect(px + 4, fy + 8, pw, hgt - 6);
    c.fillStyle = '#e7deca';
    c.fillRect(px, fy + 6, pw, hgt - 6);
    // 三开间门洞
    for (let i = 0; i < 3; i++) {
      const dw = pw / 5;
      const dx = px + pw * 0.5 + (i - 1) * (dw + 8) - dw / 2;
      c.fillStyle = 'rgba(52,44,36,.75)';
      c.beginPath();
      c.moveTo(dx, fy + hgt);
      c.lineTo(dx, fy + 18);
      c.arc(dx + dw / 2, fy + 18, dw / 2, Math.PI, 0);
      c.lineTo(dx + dw, fy + hgt);
      c.closePath(); c.fill();
    }
    // 山花
    c.fillStyle = '#efe7d4';
    c.beginPath();
    c.moveTo(px - 4, fy + 8);
    c.lineTo(px + pw / 2, fy - 4);
    c.lineTo(px + pw + 4, fy + 8);
    c.closePath(); c.fill();
    c.strokeStyle = 'rgba(70,60,45,.35)';
    c.lineWidth = 1;
    c.stroke();
    // 台阶
    c.fillStyle = '#cdc5b0';
    c.fillRect(px - 6, y + h, pw + 12, 4);
    c.fillStyle = '#bdb5a0';
    c.fillRect(px - 3, y + h + 4, pw + 6, 3);
  }

  /** 主楼：横向大体量 + 中央高塔 */
  drawTower(c, b) {
    const x = M(b.x), y = M(b.y), w = M(b.w), h = M(b.h);
    const hgt = 30, roofY = y - hgt;

    // 投影
    c.fillStyle = 'rgba(34,42,50,.22)';
    c.fillRect(x + 8, roofY + 10, w, h);

    // 两翼屋顶
    c.fillStyle = '#93a0af';
    c.fillRect(x, roofY, w, h);
    c.save();
    c.beginPath(); c.rect(x, roofY, w, h); c.clip();
    c.strokeStyle = 'rgba(0,0,0,.09)';
    for (let i = 4; i < h; i += 10) {
      c.beginPath(); c.moveTo(x, roofY + i); c.lineTo(x + w, roofY + i); c.stroke();
    }
    for (let i = 0; i < 260; i++) {
      const px = x + hash2(i * 3, Math.floor(b.x)) * w;
      const py = roofY + hash2(Math.floor(b.y), i * 3) * h;
      c.fillStyle = hash2(i, Math.floor(b.x + b.y)) > 0.5 ? 'rgba(255,255,255,.08)' : 'rgba(0,0,0,.05)';
      c.fillRect(px, py, 2, 2);
    }
    c.restore();
    // 屋面分缝
    c.strokeStyle = 'rgba(40,52,66,.18)';
    c.lineWidth = 1.5;
    for (let i = 60; i < w; i += 60) { c.beginPath(); c.moveTo(x + i, roofY); c.lineTo(x + i, roofY + h); c.stroke(); }
    for (let j = 40; j < h; j += 40) { c.beginPath(); c.moveTo(x, roofY + j); c.lineTo(x + w, roofY + j); c.stroke(); }

    // 天窗带
    for (let k = 0; k < Math.floor(w / 26); k++) {
      c.fillStyle = 'rgba(60,80,100,.22)';
      c.fillRect(x + 10 + k * 26, roofY + h * 0.2, 14, 5);
      c.fillRect(x + 10 + k * 26, roofY + h * 0.62, 14, 5);
    }

    // 立面
    const fy = y + h - hgt;
    c.fillStyle = '#7d8899';
    c.fillRect(x, fy, w, hgt);
    c.fillStyle = 'rgba(255,255,255,.10)';
    c.fillRect(x, fy, w, 2);
    for (let r = 0; r < 3; r++) {
      for (let k = 0; k < Math.floor(w / 10); k++) {
        c.fillStyle = r % 2 ? 'rgba(42,58,76,.55)' : 'rgba(240,232,205,.55)';
        c.fillRect(x + 4 + k * 10, fy + 4 + r * 8, 6, 5);
      }
    }
    c.fillStyle = 'rgba(0,0,0,.18)';
    c.fillRect(x, y + h - 3, w, 3);

    // 女儿墙
    c.strokeStyle = 'rgba(255,255,255,.32)';
    c.lineWidth = 1.5;
    c.strokeRect(x + 0.75, roofY + 0.75, w - 1.5, h - 1.5);
    c.strokeStyle = 'rgba(32,38,48,.45)';
    c.lineWidth = 1;
    c.strokeRect(x + 0.5, roofY + 0.5, w - 1, h - 1);

    // 中央塔楼
    const tw = w * 0.32, tx = x + (w - tw) / 2;
    const tTop = roofY - 52, tBot = roofY + h * 0.42;
    c.fillStyle = 'rgba(30,38,48,.25)';
    c.fillRect(tx + 6, tTop + 8, tw, tBot - tTop);
    // 塔身
    c.fillStyle = '#8895a8';
    c.fillRect(tx, tTop + 8, tw, tBot - tTop - 8);
    // 塔窗（4 列 × 5 行）
    for (let r = 0; r < 5; r++) {
      for (let k = 0; k < 4; k++) {
        c.fillStyle = (r + k) % 3 === 0 ? 'rgba(245,238,215,.60)' : 'rgba(44,60,80,.55)';
        c.fillRect(tx + 6 + k * ((tw - 12) / 4), tTop + 16 + r * 9, (tw - 12) / 4 - 4, 5);
      }
    }
    // 塔顶
    c.fillStyle = '#a4b0c0';
    c.fillRect(tx - 3, tTop, tw + 6, 9);
    c.fillStyle = 'rgba(255,255,255,.4)';
    c.fillRect(tx - 3, tTop, tw + 6, 2);
    c.strokeStyle = 'rgba(32,38,48,.4)';
    c.lineWidth = 1;
    c.strokeRect(tx - 3.5, tTop + 0.5, tw + 7, 8);
    // 旗杆
    c.fillStyle = '#cfd3d9';
    c.fillRect(x + w / 2 - 1, tTop - 16, 2, 17);
    c.fillStyle = '#c9483f';
    c.beginPath();
    c.moveTo(x + w / 2 + 1, tTop - 16);
    c.lineTo(x + w / 2 + 13, tTop - 13);
    c.lineTo(x + w / 2 + 1, tTop - 9);
    c.closePath(); c.fill();
  }

  drawPavilion(c, b) {
    const x = M(b.x), y = M(b.y), w = M(b.w), h = M(b.h);
    const cx = x + w / 2, cy = y + h / 2;
    c.fillStyle = 'rgba(40,50,45,.16)';
    c.beginPath(); c.ellipse(cx + 4, cy + h * 0.4, w * 0.45, h * 0.22, 0, 0, 7); c.fill();
    // 柱子
    c.fillStyle = '#8a4a3a';
    const pw = w * 0.08;
    c.fillRect(x + w * 0.12, y + h * 0.35, pw, h * 0.55);
    c.fillRect(x + w * 0.88 - pw, y + h * 0.35, pw, h * 0.55);
    c.fillRect(x + w * 0.5 - pw / 2, y + h * 0.38, pw, h * 0.5);
    // 台基
    c.fillStyle = '#cfc6ae';
    c.fillRect(x + w * 0.05, y + h * 0.86, w * 0.9, h * 0.12);
    // 攒尖顶
    c.fillStyle = '#5d7a63';
    c.beginPath();
    c.moveTo(cx, y - 4);
    c.lineTo(x + w * 1.02, y + h * 0.42);
    c.lineTo(x - w * 0.02, y + h * 0.42);
    c.closePath(); c.fill();
    c.fillStyle = 'rgba(255,255,255,.18)';
    c.beginPath();
    c.moveTo(cx, y - 2);
    c.lineTo(x + w * 0.55, y + h * 0.4);
    c.lineTo(cx, y + h * 0.4);
    c.closePath(); c.fill();
  }

  drawSundial(c, b) {
    const cx = M(b.x + b.w / 2), cy = M(b.y + b.h / 2);
    c.fillStyle = 'rgba(40,50,45,.18)';
    c.beginPath(); c.ellipse(cx + 3, cy + 8, 13, 7, 0, 0, 7); c.fill();
    c.fillStyle = '#cdc7b6';
    c.beginPath(); c.ellipse(cx, cy + 4, 11, 8, 0, 0, 7); c.fill();
    c.fillStyle = '#ddd8c8';
    c.beginPath(); c.ellipse(cx, cy + 2, 9, 6, 0, 0, 7); c.fill();
    c.fillStyle = '#8a8578';
    c.fillRect(cx - 1, cy - 10, 2, 14);
    c.fillStyle = '#6f6a60';
    c.beginPath(); c.ellipse(cx, cy - 10, 4, 3, 0, 0, 7); c.fill();
  }

  /** 取视野内的树（按 64px 分桶） */
  treesIn(px0, py0, px1, py1) {
    const out = [];
    const bx0 = Math.floor(px0 / 64), bx1 = Math.floor(px1 / 64);
    const by0 = Math.floor(py0 / 64), by1 = Math.floor(py1 / 64);
    for (let by = by0; by <= by1; by++) {
      for (let bx = bx0; bx <= bx1; bx++) {
        const list = this.treeBuckets.get(bx + ',' + by);
        if (!list) continue;
        for (const t of list) {
          const x = t.x * PPM, y = t.y * PPM;
          if (x < px0 - 24 || x > px1 + 24 || y < py0 - 24 || y > py1 + 24) continue;
          out.push(t);
        }
      }
    }
    return out;
  }

  /** 取视野内指定类型的场景物（按 64px 分桶），供动态层按 Y 排序绘制 */
  propsIn(px0, py0, px1, py1, kinds) {
    const out = [];
    const want = kinds && new Set(kinds);
    const bx0 = Math.floor(px0 / 64), bx1 = Math.floor(px1 / 64);
    const by0 = Math.floor(py0 / 64), by1 = Math.floor(py1 / 64);
    for (let by = by0; by <= by1; by++) {
      for (let bx = bx0; bx <= bx1; bx++) {
        const list = this.propBuckets.get(bx + ',' + by);
        if (!list) continue;
        for (const p of list) {
          if (p.hidden || p.taken) continue;
          if (want && !want.has(p.kind)) continue;
          const x = p.x * PPM, y = p.y * PPM;
          if (x < px0 - 8 || x > px1 + 8 || y < py0 - 8 || y > py1 + 8) continue;
          out.push(p);
        }
      }
    }
    return out;
  }

  /** 只有树根挡人，树冠可以走过去 */
  treeBlocked(px, py, r) {
    const bx = Math.floor(px / 64), by = Math.floor(py / 64);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const list = this.treeBuckets.get((bx + dx) + ',' + (by + dy));
        if (!list) continue;
        for (const t of list) {
          const tx = t.x * PPM, ty = t.y * PPM;
          if (Math.hypot(px - tx, py - ty) < 3.2 + r * 0.6) return true;
        }
      }
    }
    return false;
  }

  /**
   * 高大模型：4 种树型（圆冠 / 秋色 / 针叶 / 杨树），树高约 27~37px（人物 30px）。
   * 只有树根碰撞（treeBlocked 半径 3.2），树冠可穿过；canopyAlpha 仅作用于冠层。
   */
  drawTree(c, t, canopyAlpha = 1) {
    const x = M(t.x), y = M(t.y), s = t.s;
    const kind = t.kind || 'round';
    const trunkH = 18 * s;
    const R = 14 * s;
    const cy = y - trunkH;   // 树干顶端 = 树冠底

    // 影子（不受 alpha 影响）
    c.fillStyle = 'rgba(28,46,32,.20)';
    c.beginPath(); c.ellipse(x + 3, y + 2, R * 0.9, R * 0.45, 0, 0, 7); c.fill();

    // 树干
    if (kind === 'poplar') {
      c.fillStyle = '#9a9186';
      c.fillRect(x - 1.1 * s, cy, 2.2 * s, trunkH);
      c.fillStyle = 'rgba(0,0,0,.18)';
      c.fillRect(x + 0.3 * s, cy, 0.8 * s, trunkH);
    } else {
      c.fillStyle = '#6b4a33';
      c.fillRect(x - 1.4 * s, cy, 2.8 * s, trunkH);
      c.fillStyle = 'rgba(0,0,0,.25)';
      c.fillRect(x + 0.4 * s, cy, 1 * s, trunkH);
    }

    c.globalAlpha = canopyAlpha;
    if (kind === 'conifer') {
      // 针叶：4 层塔形三角，自下而上收窄
      const layers = [
        { w: 1.05, h: 0.95, col: '#1f5034' },
        { w: 0.88, h: 0.90, col: '#27603f' },
        { w: 0.70, h: 0.85, col: '#30734a' },
        { w: 0.50, h: 0.75, col: '#3a8557' },
      ];
      let top = cy + 1;
      for (const L of layers) {
        c.fillStyle = L.col;
        c.beginPath();
        c.moveTo(x, top - R * L.h);
        c.lineTo(x + R * L.w, top + 1);
        c.lineTo(x - R * L.w, top + 1);
        c.closePath(); c.fill();
        top -= R * L.h * 0.62;
      }
      c.fillStyle = 'rgba(150,205,150,.35)';
      c.beginPath();
      c.moveTo(x, top - R * 0.30);
      c.lineTo(x + R * 0.18, top + 1);
      c.lineTo(x - R * 0.18, top + 1);
      c.closePath(); c.fill();
    } else if (kind === 'poplar') {
      // 杨树：细高窄冠
      const ccx = x, ccy = cy - R * 0.75;
      c.fillStyle = '#397a45';
      c.beginPath(); c.ellipse(ccx, ccy, R * 0.52, R * 0.92, 0, 0, 7); c.fill();
      c.fillStyle = '#4d9153';
      c.beginPath(); c.ellipse(ccx - R * 0.12, ccy - R * 0.18, R * 0.34, R * 0.72, 0, 0, 7); c.fill();
      c.fillStyle = '#6fb26b';
      c.beginPath(); c.ellipse(ccx - R * 0.18, ccy - R * 0.42, R * 0.20, R * 0.42, 0, 0, 7); c.fill();
    } else {
      // 圆冠阔叶 / 秋色：多球叠加的蓬松冠
      const pal = kind === 'autumn'
        ? ['#8a4a28', '#b4682c', '#d98f3c', '#f0b45a']
        : ['#2f6b3c', '#3f8a48', '#57a45c', '#7dc07f'];
      const ccx = x, ccy = cy - R * 0.42;
      c.fillStyle = pal[0];
      c.beginPath(); c.arc(ccx, ccy, R * 1.02, 0, 7); c.fill();
      c.beginPath(); c.arc(ccx - R * 0.48, ccy + R * 0.18, R * 0.66, 0, 7); c.fill();
      c.beginPath(); c.arc(ccx + R * 0.48, ccy + R * 0.16, R * 0.64, 0, 7); c.fill();
      c.fillStyle = pal[1];
      c.beginPath(); c.arc(ccx - R * 0.08, ccy - R * 0.10, R * 0.86, 0, 7); c.fill();
      c.beginPath(); c.arc(ccx - R * 0.56, ccy + R * 0.05, R * 0.48, 0, 7); c.fill();
      c.beginPath(); c.arc(ccx + R * 0.54, ccy + R * 0.02, R * 0.46, 0, 7); c.fill();
      if (kind === 'autumn') {
        c.beginPath(); c.arc(ccx + R * 0.20, ccy + R * 0.30, R * 0.44, 0, 7); c.fill();
      }
      c.fillStyle = pal[2];
      c.beginPath(); c.arc(ccx - R * 0.28, ccy - R * 0.40, R * 0.46, 0, 7); c.fill();
      c.beginPath(); c.arc(ccx + R * 0.30, ccy - R * 0.28, R * 0.34, 0, 7); c.fill();
      c.fillStyle = pal[3];
      c.beginPath(); c.arc(ccx - R * 0.40, ccy - R * 0.52, R * 0.22, 0, 7); c.fill();
      // 叶隙点
      c.fillStyle = 'rgba(20,45,28,.28)';
      for (let i = 0; i < 3; i++) {
        const a = (t.seed * 6.28 + i * 2.1) % 6.28;
        c.fillRect(ccx + Math.cos(a) * R * 0.55, ccy + Math.sin(a) * R * 0.42, 2, 2);
      }
    }
    c.globalAlpha = 1;
  }

  drawProp(c, p) {
    if (p.hidden) return;            // 被别的玩家骑走了
    const x = M(p.x), y = M(p.y);
    if (p.kind === 'lamp') {
      // 路灯：高约 44px（人物 30px），明显高过头顶
      c.fillStyle = 'rgba(30,40,35,.2)';
      c.beginPath(); c.ellipse(x + 4, y + 3, 8, 4, 0, 0, 7); c.fill();
      c.fillStyle = '#4a4a4a';
      c.fillRect(x - 1.4, y - 42, 2.8, 42);
      c.fillStyle = 'rgba(0,0,0,.18)';
      c.fillRect(x + 0.5, y - 42, 0.9, 42);
      c.fillStyle = '#4a4a4a';
      c.fillRect(x - 1.4, y - 44, 9, 2.4);         // 弯臂
      c.fillStyle = '#6a6a6a';
      c.fillRect(x + 2, y - 44, 7, 2.4);           // 灯罩
      c.fillStyle = '#f3e3b0';
      c.fillRect(x + 2.5, y - 42, 6, 4.4);         // 灯头
      c.fillStyle = '#5a5a5a';
      c.fillRect(x - 3, y - 2, 6, 2);              // 基座
    } else if (p.kind === 'stone') {
      c.fillStyle = '#b9b2a0';
      c.beginPath(); c.ellipse(x, y, 4, 3, 0, 0, 7); c.fill();
    } else if (p.kind === 'statue') {
      c.fillStyle = 'rgba(30,40,35,.2)';
      c.beginPath(); c.ellipse(x + 3, y + 5, 9, 5, 0, 0, 7); c.fill();
      c.fillStyle = '#c8c2b0';
      c.fillRect(x - 6, y - 3, 12, 6);
      c.fillStyle = '#d8d2c0';
      c.fillRect(x - 2, y - 14, 4, 12);
      c.beginPath(); c.arc(x, y - 16, 3, 0, 7); c.fill();
    } else if (p.kind === 'flag') {
      c.fillStyle = '#8a8a8a';
      c.fillRect(x - 1, y - 30, 2, 30);
      c.fillStyle = '#c0392b';
      c.beginPath();
      c.moveTo(x + 1, y - 30); c.lineTo(x + 14, y - 26); c.lineTo(x + 1, y - 21);
      c.closePath(); c.fill();
    } else if (p.kind === 'planter') {
      c.fillStyle = 'rgba(30,45,35,.20)';
      c.fillRect(x - 7, y - 3, 16, 7);
      c.fillStyle = '#9b8f78';
      c.fillRect(x - 8, y - 6, 16, 7);
      c.fillStyle = '#b0a48c';
      c.fillRect(x - 8, y - 6, 16, 2);
      c.fillStyle = '#4e8f4f';
      c.fillRect(x - 6, y - 9, 12, 4);
      c.fillStyle = '#f2d45c';
      c.fillRect(x - 4, y - 10, 2, 2);
      c.fillRect(x + 2, y - 10, 2, 2);
      c.fillStyle = '#e88c8c';
      c.fillRect(x - 1, y - 11, 2, 2);
    } else if (p.kind === 'bench') {
      // 长椅：约 1.8m × 0.5m，和人物同一视觉比例
      c.save();
      c.translate(x, y);
      c.rotate(p.ang || 0);
      // 影子
      c.fillStyle = 'rgba(30,45,35,.20)';
      c.fillRect(-16, -3, 33, 8);
      // 椅腿
      c.fillStyle = '#5a5348';
      c.fillRect(-14, 2, 3, 4);
      c.fillRect(11, 2, 3, 4);
      c.fillRect(-14, -10, 3, 4);
      c.fillRect(11, -10, 3, 4);
      // 靠背（远侧）
      c.fillStyle = '#7d5f3f';
      c.fillRect(-16, -15, 32, 4);
      c.fillStyle = '#9a7850';
      c.fillRect(-16, -15, 32, 2);
      // 座面
      c.fillStyle = '#8a6a45';
      c.fillRect(-16, -10, 32, 9);
      c.fillStyle = '#a3805a';
      c.fillRect(-16, -10, 32, 3);
      // 木条缝
      c.strokeStyle = 'rgba(60,45,30,.35)';
      c.lineWidth = 1;
      for (let i = -12; i < 16; i += 5) {
        c.beginPath(); c.moveTo(i, -10); c.lineTo(i, -1); c.stroke();
      }
      c.fillStyle = 'rgba(40,32,24,.25)';
      c.fillRect(-16, -1, 32, 2);
      c.restore();
    } else if (p.kind === 'bike') {
      // 自行车：约 1.7m 长，侧视两个轮子，和人物同一视觉比例
      c.save();
      c.translate(x, y);
      c.rotate(p.ang || 0);
      drawBike(c, 0, 0, 'right', 0, BIKE_COLORS[(p.color || 0) % BIKE_COLORS.length]);
      c.restore();
    } else if (p.kind === 'flowers') {
      const s = p.seed || 0;
      const n = p.n || 3;
      // 叶底
      c.fillStyle = 'rgba(62,120,66,.55)';
      c.fillRect(x - 3, y - 1, 7, 2);
      const PETA = ['#f6f2e4', '#f4d35e', '#e88fa6', '#c9a6e0', '#f08a5d', '#f7f7ff'];
      for (let i = 0; i < n; i++) {
        const a = s * 6.283 + i * 2.1;
        const dx = Math.cos(a) * (1.2 + (i % 3) * 1.1);
        const dy = Math.sin(a) * 0.9 - (i % 2) * 1.0;
        c.fillStyle = PETA[Math.floor(((s * 97 + i * 37) % 6 + 6) % 6)];
        c.fillRect(x + dx, y + dy - 1, 2.3, 2.3);
        if (i % 2 === 0) {
          c.fillStyle = 'rgba(250,214,90,.9)';
          c.fillRect(x + dx + 0.5, y + dy - 0.5, 1, 1);
        }
      }
    } else if (p.kind === 'bush') {
      const s = p.seed || 0;
      const r = 3.4 + s * 2.2;
      c.fillStyle = 'rgba(30,50,35,.18)';
      c.beginPath(); c.ellipse(x + 1.5, y + 1.5, r * 1.05, r * 0.6, 0, 0, 7); c.fill();
      c.fillStyle = '#3f7a45';
      c.beginPath(); c.arc(x - r * 0.4, y - r * 0.1, r * 0.78, 0, 7); c.fill();
      c.beginPath(); c.arc(x + r * 0.45, y - r * 0.05, r * 0.7, 0, 7); c.fill();
      c.fillStyle = '#4e9253';
      c.beginPath(); c.arc(x, y - r * 0.55, r * 0.72, 0, 7); c.fill();
      c.fillStyle = 'rgba(140,196,124,.85)';
      c.beginPath(); c.arc(x - r * 0.25, y - r * 0.75, r * 0.32, 0, 7); c.fill();
      if (s > 0.72) {
        c.fillStyle = '#f4d35e';
        c.fillRect(x + r * 0.3, y - r * 0.5, 1.6, 1.6);
        c.fillRect(x - r * 0.6, y - r * 0.2, 1.6, 1.6);
      }
    } else if (p.use) {
      const sc = OBJ_SCALE[p.kind] || 1;
      c.save();
      if (sc !== 1) { c.translate(x, y); c.scale(sc, sc); c.translate(-x, -y); }
      this.drawObject(c, p, x, y);
      c.restore();
    }
  }


  /** 场景物绘制（垃圾桶 / 告示牌 / 售货机 / 车站牌 / 邮筒 / 直饮水 / 快递柜 / 猫 / 锥桶 / 消防栓） */
  drawObject(c, p, x, y) {
    if (false) {}
    else if (p.kind === 'bin') {
          c.fillStyle = 'rgba(30,45,35,.22)';
          c.beginPath(); c.ellipse(x + 1, y + 1, 6, 2.6, 0, 0, 7); c.fill();
          c.fillStyle = '#2f6b46'; c.fillRect(x - 5, y - 11, 10, 11);
          c.fillStyle = '#3b8157'; c.fillRect(x - 5, y - 11, 10, 3);
          c.fillStyle = '#245239'; c.fillRect(x - 5, y - 1, 10, 1.5);
          c.fillStyle = 'rgba(255,255,255,.75)'; c.fillRect(x - 3.5, y - 8, 7, 4);
          c.fillStyle = '#2f6b46'; c.fillRect(x - 2, y - 7.2, 4, 2.4);
          c.fillStyle = '#4a8f61'; c.fillRect(x - 6, y - 12.5, 12, 2.2);
        } else if (p.kind === 'board') {
          c.fillStyle = 'rgba(30,45,35,.22)';
          c.fillRect(x - 13, y, 27, 3);
          // 立柱
          c.fillStyle = '#6a6154';
          c.fillRect(x - 11, y - 16, 2, 16);
          c.fillRect(x + 9, y - 16, 2, 16);
          // 面板
          c.fillStyle = '#8a7f6c'; c.fillRect(x - 15, y - 32, 30, 17);
          c.fillStyle = '#f2ecdc'; c.fillRect(x - 13.5, y - 30.5, 27, 14);
          c.fillStyle = '#b8442f'; c.fillRect(x - 13.5, y - 30.5, 27, 3);
          // 字迹
          c.fillStyle = 'rgba(70,62,48,.55)';
          for (let i = 0; i < 4; i++) c.fillRect(x - 11, y - 25 + i * 2.6, 16 + (i % 2) * 6, 1.2);
        } else if (p.kind === 'vending') {
          c.fillStyle = 'rgba(30,45,35,.24)';
          c.beginPath(); c.ellipse(x + 1.5, y + 1, 8, 3, 0, 0, 7); c.fill();
          c.fillStyle = '#b8442f'; c.fillRect(x - 7, y - 20, 14, 20);
          c.fillStyle = '#a03a28'; c.fillRect(x - 7, y - 20, 14, 2);
          c.fillStyle = '#22303c'; c.fillRect(x - 5, y - 17.5, 8, 13);
          // 货道
          const cols = ['#e8d25c', '#6fbf73', '#4fa3c7', '#e05c5c'];
          for (let r2 = 0; r2 < 3; r2++) {
            for (let i = 0; i < 3; i++) {
              c.fillStyle = cols[(r2 * 3 + i) % 4];
              c.fillRect(x - 4.4 + i * 2.6, y - 16 + r2 * 4, 1.8, 2.6);
            }
          }
          c.fillStyle = '#f2ecdc'; c.fillRect(x + 3.6, y - 16, 2.4, 5);
          c.fillStyle = 'rgba(140,220,255,.35)'; c.fillRect(x - 5, y - 17.5, 8, 2);
          c.fillStyle = '#1d2833'; c.fillRect(x - 4, y - 3.5, 6, 2.4);
        } else if (p.kind === 'shuttle') {
          c.fillStyle = 'rgba(30,45,35,.22)';
          c.beginPath(); c.ellipse(x + 1, y + 1, 4, 2, 0, 0, 7); c.fill();
          c.fillStyle = '#6f767e'; c.fillRect(x - 1, y - 24, 2, 24);
          // 牌
          c.fillStyle = '#edf1f4'; c.fillRect(x - 6, y - 34, 12, 11);
          c.fillStyle = '#2e6ba8'; c.fillRect(x - 6, y - 34, 12, 3);
          c.fillStyle = 'rgba(46,107,168,.85)'; c.fillRect(x - 4.5, y - 29, 9, 1.4);
          c.fillStyle = 'rgba(46,107,168,.55)'; c.fillRect(x - 4.5, y - 26.5, 6, 1.4);
          // 时刻表
          c.fillStyle = '#f7f3e6'; c.fillRect(x + 2, y - 22, 9, 13);
          c.fillStyle = 'rgba(70,62,48,.5)';
          for (let i = 0; i < 5; i++) c.fillRect(x + 3, y - 20.5 + i * 2.3, 7, 1);
        } else if (p.kind === 'postbox') {
          c.fillStyle = 'rgba(30,45,35,.22)';
          c.beginPath(); c.ellipse(x + 1, y + 1, 5, 2.4, 0, 0, 7); c.fill();
          c.fillStyle = '#2f6b46'; c.fillRect(x - 5, y - 16, 10, 16);
          c.fillStyle = '#3b8157'; c.fillRect(x - 5, y - 16, 10, 2);
          c.fillStyle = '#1f4a31'; c.fillRect(x - 2.5, y - 12.5, 5, 2);
          c.fillStyle = '#f5f1e4'; c.fillRect(x - 2, y - 9, 4, 4);
          c.fillStyle = '#2f6b46'; c.fillRect(x - 1.4, y - 8, 2.8, 2.4);
        } else if (p.kind === 'fountain') {
          c.fillStyle = 'rgba(30,45,35,.2)';
          c.beginPath(); c.ellipse(x + 1, y + 1, 5, 2.2, 0, 0, 7); c.fill();
          c.fillStyle = '#b9c0c6'; c.fillRect(x - 4, y - 5, 8, 5);
          c.fillStyle = '#cdd3d8'; c.fillRect(x - 4, y - 13, 8, 9);
          c.fillStyle = '#8e979e'; c.fillRect(x - 2, y - 11, 4, 3);
          c.fillStyle = 'rgba(120,190,225,.9)'; c.fillRect(x - 1, y - 9, 2, 3);
          c.fillStyle = '#e8ecef'; c.fillRect(x - 4, y - 13, 8, 1.6);
        } else if (p.kind === 'locker') {
          c.fillStyle = 'rgba(30,45,35,.22)';
          c.fillRect(x - 13, y, 27, 3);
          c.fillStyle = '#7f8a76'; c.fillRect(x - 13, y - 18, 26, 18);
          // 柜门
          for (let r2 = 0; r2 < 3; r2++) {
            for (let i = 0; i < 5; i++) {
              c.fillStyle = (r2 + i) % 3 === 0 ? '#c9b45a' : '#dcd8a8';
              c.fillRect(x - 12 + i * 5, y - 16.5 + r2 * 5, 4.2, 4.2);
            }
          }
          c.fillStyle = '#2b3a44'; c.fillRect(x - 12, y - 18, 26, 2.4);
          c.fillStyle = '#8fd3ff'; c.fillRect(x + 6, y - 13, 5, 3.6);
          c.fillStyle = '#39424a'; c.fillRect(x - 12, y - 1.5, 26, 1.5);
        } else if (p.kind === 'cat') {
          const fur = '#d8a05e', dark = '#b47c3e';
          c.fillStyle = 'rgba(30,45,35,.22)';
          c.beginPath(); c.ellipse(x, y + 1, 7, 2.4, 0, 0, 7); c.fill();
          c.fillStyle = fur;
          c.beginPath(); c.ellipse(x, y - 3, 6, 3.4, 0, 0, 7); c.fill();
          c.beginPath(); c.arc(x + 5.5, y - 5.5, 3, 0, 7); c.fill();
          // 耳朵
          c.beginPath(); c.moveTo(x + 3.6, y - 8); c.lineTo(x + 4.6, y - 10.5); c.lineTo(x + 5.8, y - 8); c.fill();
          c.beginPath(); c.moveTo(x + 6.2, y - 8); c.lineTo(x + 7.6, y - 10.2); c.lineTo(x + 8, y - 7.6); c.fill();
          // 尾巴
          c.strokeStyle = dark; c.lineWidth = 1.6; c.lineCap = 'round';
          c.beginPath(); c.moveTo(x - 5.6, y - 3); c.quadraticCurveTo(x - 9, y - 2, x - 8, y - 6); c.stroke();
          c.strokeStyle = dark; c.lineWidth = 1;
          c.beginPath(); c.moveTo(x - 2, y - 6); c.lineTo(x - 1, y - 4); c.stroke();
          // 眼睛
          c.fillStyle = '#2a2a2a';
          c.fillRect(x + 5, y - 6, 1.2, 1.2);
          c.fillRect(x + 7, y - 6, 1.2, 1.2);
        } else if (p.kind === 'cone') {
          c.fillStyle = 'rgba(30,45,35,.2)';
          c.beginPath(); c.ellipse(x, y + 1, 4.5, 2, 0, 0, 7); c.fill();
          c.fillStyle = '#e07a2e';
          c.beginPath();
          c.moveTo(x, y - 12); c.lineTo(x + 4.5, y); c.lineTo(x - 4.5, y); c.closePath(); c.fill();
          c.fillStyle = '#f5f1e4'; c.fillRect(x - 3, y - 7.5, 6, 2.2);
          c.fillStyle = '#c2641f'; c.fillRect(x - 5, y - 1.6, 10, 2);
        } else if (p.kind === 'banner') {
      const txt = p.text || '欢迎';
      c.font = '600 9px ui-monospace, "Noto Sans Mono CJK SC", monospace';
      const tw = Math.round(c.measureText(txt).width);
      const halfW = Math.max(22, tw / 2 + 7);
      // 两根杆（高过头顶，人站在下面也挡不住字）
      c.fillStyle = '#6f6a5e';
      c.fillRect(x - halfW - 1, y - 62, 2.4, 62);
      c.fillRect(x + halfW - 1.4, y - 62, 2.4, 62);
      c.fillStyle = '#8a8478';
      c.fillRect(x - halfW - 3, y - 62, 6, 2.4);
      c.fillRect(x + halfW - 3, y - 62, 6, 2.4);
      // 红布
      c.fillStyle = '#b8342a';
      c.fillRect(x - halfW, y - 59, halfW * 2, 17);
      c.fillStyle = '#cf4438';
      c.fillRect(x - halfW, y - 59, halfW * 2, 2.5);
      c.fillStyle = 'rgba(0,0,0,.18)';
      c.fillRect(x - halfW, y - 44.5, halfW * 2, 2.5);
      // 挂绳
      c.strokeStyle = 'rgba(60,54,44,.5)';
      c.lineWidth = 1;
      c.beginPath(); c.moveTo(x - halfW, y - 62); c.lineTo(x - halfW, y - 59); c.stroke();
      c.beginPath(); c.moveTo(x + halfW, y - 62); c.lineTo(x + halfW, y - 59); c.stroke();
      // 白字
      c.fillStyle = '#fdf6e6';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(txt, x, y - 50.4);
      c.textAlign = 'start';
      c.textBaseline = 'alphabetic';
    } else if (p.kind === 'busstop') {
      const col = p.color || '#3f7fc4';
      // 影子 + 杆
      c.fillStyle = 'rgba(30,45,35,.20)';
      c.beginPath(); c.ellipse(x + 1, y + 1, 4.5, 2, 0, 0, 7); c.fill();
      c.fillStyle = '#6f767e';
      c.fillRect(x - 1, y - 26, 2, 26);
      // 站牌：圆角牌 + 线路色条
      c.fillStyle = '#fbf7ec';
      c.fillRect(x - 7, y - 38, 14, 13);
      c.fillStyle = col;
      c.fillRect(x - 7, y - 38, 14, 4);
      c.fillStyle = 'rgba(60,54,44,.75)';
      c.fillRect(x - 5, y - 32, 10, 1.4);
      c.fillRect(x - 5, y - 29.5, 7, 1.4);
      // 顶部小巴士剪影
      c.fillStyle = '#fff';
      c.fillRect(x - 3.5, y - 36.5, 7, 2.2);
      // 时刻表小板
      c.fillStyle = '#e8e2d0';
      c.fillRect(x + 3, y - 22, 8, 10);
      c.fillStyle = 'rgba(70,62,48,.45)';
      for (let i = 0; i < 4; i++) c.fillRect(x + 4, y - 20.5 + i * 2.2, 6, 1);
    } else if (p.kind === 'hydrant') {
          c.fillStyle = 'rgba(30,45,35,.2)';
          c.beginPath(); c.ellipse(x, y + 1, 4, 1.8, 0, 0, 7); c.fill();
          c.fillStyle = '#b8342a'; c.fillRect(x - 3, y - 9, 6, 9);
          c.fillStyle = '#d0473a'; c.fillRect(x - 3, y - 9, 6, 2);
          c.fillStyle = '#8f241c'; c.fillRect(x - 5.5, y - 6.5, 2.5, 2.4);
          c.fillRect(x + 3, y - 6.5, 2.5, 2.4);
          c.fillStyle = '#c9c2b4'; c.fillRect(x - 1.6, y - 11.5, 3.2, 2.5);
          c.fillStyle = 'rgba(255,255,255,.35)'; c.fillRect(x - 2, y - 8, 1, 5);
        }
  }
  /** 主渲染入口：只保证视口内的块，视口外多留一圈预取，再远的回收 */
  draw(ctx, cam, viewW, viewH, time) {
    const zoom = cam.zoom;
    const sx = Math.round(cam.x - viewW / 2 / zoom);
    const sy = Math.round(cam.y - viewH / 2 / zoom);
    const sw = Math.ceil(viewW / zoom), sh = Math.ceil(viewH / zoom);

    const cx0 = Math.max(0, Math.floor(sx / CHUNK));
    const cy0 = Math.max(0, Math.floor(sy / CHUNK));
    const cx1 = Math.min(CHUNKS_X - 1, Math.floor((sx + sw) / CHUNK));
    const cy1 = Math.min(CHUNKS_Y - 1, Math.floor((sy + sh) / CHUNK));

    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.scale(zoom, zoom);
    ctx.translate(-sx, -sy);
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        ctx.drawImage(this.getChunk(cx, cy), cx * CHUNK, cy * CHUNK);
      }
    }
    ctx.restore();

    // 每帧最多预生成 1 块邻接区块，避免走路时卡顿
    this.prefetchOnce(cx0, cy0, cx1, cy1);
    // 回收远处区块：内存只与视口有关，与地图总面积无关
    this.evict(Math.floor(cam.x / CHUNK), Math.floor(cam.y / CHUNK), KEEP_RADIUS);
  }

  prefetchOnce(cx0, cy0, cx1, cy1) {
    for (let cy = cy0 - 1; cy <= cy1 + 1; cy++) {
      for (let cx = cx0 - 1; cx <= cx1 + 1; cx++) {
        if (cx < 0 || cy < 0 || cx >= CHUNKS_X || cy >= CHUNKS_Y) continue;
        if (cx >= cx0 && cx <= cx1 && cy >= cy0 && cy <= cy1) continue;
        if (this.chunks.has(cx + ',' + cy)) continue;
        this.getChunk(cx, cy);
        return;
      }
    }
  }

  evict(ccx, ccy, radius) {
    for (const key of [...this.chunks.keys()]) {
      const [x, y] = key.split(',').map(Number);
      if (Math.abs(x - ccx) > radius || Math.abs(y - ccy) > radius) this.chunks.delete(key);
    }
  }

  stats() {
    return { chunks: this.chunks.size, mb: +(this.chunks.size * 1).toFixed(1), trees: this.trees.length };
  }
}

function polyBBox(pts) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return { x0, y0, x1, y1 };
}

function roundRect(c, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + rr, y);
  c.arcTo(x + w, y, x + w, y + h, rr);
  c.arcTo(x + w, y + h, x, y + h, rr);
  c.arcTo(x, y + h, x, y, rr);
  c.arcTo(x, y, x + w, y, rr);
  c.closePath();
}

function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  let r = (n >> 16) + amt, g = ((n >> 8) & 255) + amt, b = (n & 255) + amt;
  r = Math.max(0, Math.min(255, r)); g = Math.max(0, Math.min(255, g)); b = Math.max(0, Math.min(255, b));
  return `rgb(${r},${g},${b})`;
}
