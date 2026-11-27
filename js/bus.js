/**
 * 校园巴士：两条环线，沿真实道路跑，每站停靠 10 秒。
 *
 * 路网本身按 OSM 的"一条路一条线"存，端点互不相连（直接建图会有 200 多个连通块）。
 * 所以先把所有道路两两求交、在交点处切开，建成真正连通的图，
 * 再在图上用最短路把 4 个锚点串成一个闭环。
 */
import { MAP, PPM, BUILDINGS } from './world.js';
import { worldTime } from './npcs.js';

const ROUTE_STYLE = [
  { name: '1 号线', color: '#3f7fc4', speed: 220, stops: 9, ring: 560, rot: 0.55 },
  { name: '2 号线', color: '#d9822b', speed: 210, stops: 9, ring: 900, rot: 1.35 },
];

/** 每站停靠时间（秒） */
export const DWELL = 10;

function polyLen(pts) {
  let L = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    L += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
  }
  return L;
}

function centerOf(pts) {
  let x = 0, y = 0;
  for (const p of pts) { x += p[0]; y += p[1]; }
  return { x: x / pts.length, y: y / pts.length };
}

/** 沿折线取距离 d 处的点与切向 */
export function pointAtPts(pts, d) {
  let acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
    const len = Math.hypot(bx - ax, by - ay) || 1e-6;
    if (acc + len >= d) {
      const t = (d - acc) / len;
      return { x: ax + (bx - ax) * t, y: ay + (by - ay) * t, dx: (bx - ax) / len, dy: (by - ay) / len };
    }
    acc += len;
  }
  const n = pts.length - 1;
  const [ax, ay] = pts[n - 1], [bx, by] = pts[n];
  const len = Math.hypot(bx - ax, by - ay) || 1e-6;
  return { x: bx, y: by, dx: (bx - ax) / len, dy: (by - ay) / len };
}

/* ---------------- 路网求交 ---------------- */

/** 线段相交：返回两段的参数 t/u 与交点 */
function segInt(p1, q1, p2, q2) {
  const r = [q1[0] - p1[0], q1[1] - p1[1]];
  const s = [q2[0] - p2[0], q2[1] - p2[1]];
  const den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < 1e-9) return null;
  const dx = p2[0] - p1[0], dy = p2[1] - p1[1];
  const t = (dx * s[1] - dy * s[0]) / den;
  const u = (dx * r[1] - dy * r[0]) / den;
  if (t < -0.001 || t > 1.001 || u < -0.001 || u > 1.001) return null;
  return { t: Math.max(0, Math.min(1, t)), u: Math.max(0, Math.min(1, u)), p: [p1[0] + r[0] * t, p1[1] + r[1] * t] };
}

/** 建图：交点切分 + 端点合并，得到连通的节点/边 */
function buildGraph(roads) {
  const boxes = roads.map((r) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of r.pts) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
    return { x0, y0, x1, y1 };
  });
  const cuts = roads.map(() => []);

  for (let i = 0; i < roads.length; i++) {
    const A = roads[i].pts;
    for (let ai = 0; ai < A.length - 1; ai++) {
      const p1 = A[ai], q1 = A[ai + 1];
      const sx0 = Math.min(p1[0], q1[0]), sx1 = Math.max(p1[0], q1[0]);
      const sy0 = Math.min(p1[1], q1[1]), sy1 = Math.max(p1[1], q1[1]);
      for (let j = i + 1; j < roads.length; j++) {
        const b = boxes[j];
        if (b.x0 > sx1 + 0.5 || b.x1 < sx0 - 0.5 || b.y0 > sy1 + 0.5 || b.y1 < sy0 - 0.5) continue;
        const B = roads[j].pts;
        for (let bi = 0; bi < B.length - 1; bi++) {
          const r = segInt(p1, q1, B[bi], B[bi + 1]);
          if (!r) continue;
          cuts[i].push({ seg: ai, t: r.t, p: r.p });
          cuts[j].push({ seg: bi, t: r.u, p: r.p });
        }
      }
    }
  }

  const cell = new Map();
  const nodes = [];
  const edges = [];
  const nodeAt = (p) => {
    const gx = Math.round(p[0] / 4), gy = Math.round(p[1] / 4);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = cell.get((gx + dx) + ',' + (gy + dy));
        if (!list) continue;
        for (const id of list) {
          if (Math.hypot(nodes[id].x - p[0], nodes[id].y - p[1]) < 1.6) return id;
        }
      }
    }
    const id = nodes.length;
    nodes.push({ x: p[0], y: p[1], edges: [] });
    const k = gx + ',' + gy;
    let list = cell.get(k);
    if (!list) { list = []; cell.set(k, list); }
    list.push(id);
    return id;
  };
  const addEdge = (na, nb, a, b, w) => {
    if (na === nb) return;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 0.6) return;
    edges.push({ na, nb, pts: [[a[0], a[1]], [b[0], b[1]]], len, w });
    nodes[na].edges.push(edges.length - 1);
    nodes[nb].edges.push(edges.length - 1);
  };

  for (let i = 0; i < roads.length; i++) {
    const pts = roads[i].pts;
    const w = roads[i].w || 6;
    const list = cuts[i].sort((a, b) => a.seg - b.seg || a.t - b.t);
    let ci = 0;
    let prevNode = nodeAt(pts[0]);
    let prevPt = pts[0];
    for (let s = 0; s < pts.length - 1; s++) {
      const end = pts[s + 1];
      while (ci < list.length && list[ci].seg === s) {
        const c = list[ci++];
        if (c.t > 0.002 && c.t < 0.998) {
          const n = nodeAt(c.p);
          addEdge(prevNode, n, prevPt, c.p, w);
          prevNode = n;
          prevPt = c.p;
        }
      }
      const n2 = nodeAt(end);
      addEdge(prevNode, n2, prevPt, end, w);
      prevNode = n2;
      prevPt = end;
    }
  }
  return { nodes, edges };
}

/** 最小堆 */
function heapPush(h, d, v) {
  h.push([d, v]);
  let i = h.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (h[p][0] <= h[i][0]) break;
    const t = h[p]; h[p] = h[i]; h[i] = t;
    i = p;
  }
}
function heapPop(h) {
  const top = h[0];
  const last = h.pop();
  if (h.length) {
    h[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      if (l < h.length && h[l][0] < h[m][0]) m = l;
      if (r < h.length && h[r][0] < h[m][0]) m = r;
      if (m === i) break;
      const t = h[m]; h[m] = h[i]; h[i] = t;
      i = m;
    }
  }
  return top;
}

/** 最短路（Dijkstra）：主路权重低，已用过的边加权，逼着它绕新路 */
function shortestPath(G, from, to, used) {
  const n = G.nodes.length;
  const dist = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  const prevEdge = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);
  dist[from] = 0;
  const heap = [];
  heapPush(heap, 0, from);
  while (heap.length) {
    const [d, v] = heapPop(heap);
    if (done[v]) continue;
    done[v] = 1;
    if (v === to) break;
    for (const eid of G.nodes[v].edges) {
      const e = G.edges[eid];
      const nx = e.na === v ? e.nb : e.na;
      if (done[nx]) continue;
      let cost = e.len;
      if (e.w >= 8) cost *= 0.85;
      if (used && used.has(eid)) cost *= 3;
      const nd = d + cost;
      if (nd < dist[nx]) {
        dist[nx] = nd;
        prev[nx] = v;
        prevEdge[nx] = eid;
        heapPush(heap, nd, nx);
      }
    }
  }
  if (!done[to]) return null;
  const path = [];
  let cur = to;
  while (cur !== from) {
    if (prev[cur] < 0) return null;
    path.push(prevEdge[cur]);
    cur = prev[cur];
  }
  return path.reverse();
}

/** 把一串边拼成折线 */
function stitch(G, path, startNode, pts, used) {
  let cur = startNode;
  for (const eid of path) {
    if (used) used.add(eid);
    const e = G.edges[eid];
    const fwd = e.na === cur;
    const seq = fwd ? e.pts : [e.pts[1], e.pts[0]];
    for (let k = pts.length ? 1 : 0; k < seq.length; k++) {
      const p = seq[k];
      const last = pts[pts.length - 1];
      if (last && Math.hypot(last[0] - p[0], last[1] - p[1]) < 0.4) continue;
      pts.push([p[0], p[1]]);
    }
    cur = fwd ? e.nb : e.na;
  }
  return cur;
}

/**
 * 绕一圈：在中心外 ring 米的圆上取 4 个锚点，逐个用最短路连起来，最后一腿回到起点。
 * 全部沿真实道路，所以天然不会穿过建筑。
 */
function buildRingRoute(G, ccx, ccy, ring, rot) {
  const anchors = [];
  for (let k = 0; k < 4; k++) {
    const ang = rot + (k * Math.PI) / 2;
    const px = ccx + Math.cos(ang) * ring;
    const py = ccy + Math.sin(ang) * ring;
    let best = -1, bd = 1e9;
    for (let i = 0; i < G.nodes.length; i++) {
      const n = G.nodes[i];
      if (n.edges.length < 2) continue;
      const d = Math.hypot(n.x - px, n.y - py);
      if (d < bd) { bd = d; best = i; }
    }
    if (best >= 0 && !anchors.includes(best)) anchors.push(best);
  }
  if (anchors.length < 3) return null;

  const used = new Set();
  const pts = [];
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i], b = anchors[(i + 1) % anchors.length];
    const p = shortestPath(G, a, b, used);
    if (!p) return null;
    stitch(G, p, a, pts, used);
  }
  if (pts.length < 8) return null;
  const len = polyLen(pts);
  return len > 800 ? { pts, len } : null;
}

/** 兜底：核心区实在没有闭环时，沿主路走一条往返线 */
function buildCoreLine(ccx, ccy) {
  const cands = MAP.roads.filter((r) => r.kind !== 'path' && polyLen(r.pts) >= 200);
  if (!cands.length) return null;
  const midOf = (r) => r.pts[Math.floor(r.pts.length / 2)];
  let seed = null, bestScore = -1e9;
  for (const r of cands) {
    const m = midOf(r);
    const score = polyLen(r.pts) - Math.hypot(m[0] - ccx, m[1] - ccy) * 1.2;
    if (score > bestScore) { bestScore = score; seed = r; }
  }
  if (!seed) return null;
  const chain = seed.pts.map((p) => [p[0], p[1]]);
  const back = chain.slice().reverse().slice(1);
  const pts = chain.concat(back);
  return { pts, len: polyLen(pts), outAndBack: true };
}

/** 沿环线均匀取 n 个站点，位置取在路肩 */
function pickStops(pts, len, n) {
  const stops = [];
  for (let i = 0; i < n; i++) {
    const d = (len * i) / n;
    const p = pointAtPts(pts, d);
    const nx = -p.dy, ny = p.dx;
    stops.push({ x: p.x + nx * 4.2, y: p.y + ny * 4.2, d });
  }
  return stops;
}

let cached = null;

/** 返回两条环线：{ name, color, pts(米), len, stops } */
export function buildRoutes() {
  if (cached) return cached;
  const roads = MAP.roads.filter((r) => r.kind !== 'path');
  const G = buildGraph(roads);

  // 校园中心（所有建筑的质心）
  let ccx = 0, ccy = 0;
  for (const b of BUILDINGS) { ccx += b.cx; ccy += b.cy; }
  ccx /= BUILDINGS.length; ccy /= BUILDINGS.length;

  const picked = [];
  for (const st of ROUTE_STYLE) {
    const r = buildRingRoute(G, ccx, ccy, st.ring, st.rot);
    if (r) picked.push({ ...r, style: st });
  }
  if (!picked.length) {
    const core = buildCoreLine(ccx, ccy);
    if (core) picked.push({ ...core, style: ROUTE_STYLE[0] });
  }

  cached = picked.map((c, i) => {
    const style = c.style || ROUTE_STYLE[i] || ROUTE_STYLE[0];
    return {
      id: i,
      name: style.name,
      color: style.color,
      speed: style.speed,
      pts: c.pts,
      len: c.len,
      outAndBack: !!c.outAndBack,
      stops: pickStops(c.pts, c.len, style.stops),
    };
  });
  return cached;
}

/** 一圈的时间表：到站停 10 秒、走一段、再停。所有人算出来一样 */
function buildTimetable(route) {
  const stops = route.stops.slice().sort((a, b) => a.d - b.d);
  const segs = [];
  let t = 0;
  for (let i = 0; i < stops.length; i++) {
    const a = stops[i], b = stops[(i + 1) % stops.length];
    segs.push({ dwell: true, t0: t, t1: t + DWELL, d: a.d });
    t += DWELL;
    const dist = (((b.d - a.d) % route.len) + route.len) % route.len || route.len;
    const dur = dist / (route.speed / PPM);   // speed 是 px/s，dist 是米
    segs.push({ dwell: false, t0: t, t1: t + dur, d0: a.d, dist });
    t += dur;
  }
  return { segs, period: t };
}

/** 时间表里的某个时刻 → 线上里程 */
function dAtTime(table, len, t) {
  const T = ((t % table.period) + table.period) % table.period;
  for (const s of table.segs) {
    if (T < s.t0 || T >= s.t1) continue;
    if (s.dwell) return s.d;
    const k = (T - s.t0) / (s.t1 - s.t0);
    let d = s.d0 + s.dist * k;
    if (d >= len) d -= len;
    return d;
  }
  return 0;
}

/** 车辆状态：按时间表跑（含停站），所有客户端算出来一致 */
export class BusFleet {
  constructor(routes) {
    this.buses = [];
    routes.forEach((r) => {
      const table = buildTimetable(r);
      r.table = table;
      [0, 0.5].forEach((ph) => {
        this.buses.push({
          route: r,
          table,
          offset: table.period * ph,
          t: 0,
          speed: r.speed,
          x: 0, y: 0, dir: 1, ang: 0,
          dwelling: false,
        });
      });
    });
    this.update(worldTime());
  }

  update(wt) {
    if (wt === undefined) wt = worldTime();
    for (const b of this.buses) {
      const T = ((wt + b.offset) % b.table.period + b.table.period) % b.table.period;
      b.t = T;
      b.d = dAtTime(b.table, b.route.len, T);
      b.dwelling = b.table.segs.some((s) => s.dwell && T >= s.t0 && T < s.t1);
      const p = pointAtPts(b.route.pts, b.d);
      b.x = p.x * PPM;
      b.y = p.y * PPM;
      b.ang = Math.atan2(p.dy, p.dx);
    }
  }

  /** 某站下一班还有多少秒（按时间表算，含停站） */
  etaTo(stop) {
    let best = Infinity;
    for (const b of this.buses) {
      if (b.route !== stop.route) continue;
      for (const s of b.table.segs) {
        if (!s.dwell || Math.abs(s.d - stop.d) > 0.6) continue;
        let dt = s.t0 - b.t;
        if (dt < -0.5) dt += b.table.period;
        if (dt < best) best = Math.max(0, dt);
      }
    }
    return best;
  }

  /** 离某点最近的一辆车 */
  nearest(x, y, maxDist) {
    let best = null, bd = maxDist;
    for (const b of this.buses) {
      const d = Math.hypot(b.x - x, b.y - y);
      if (d < bd) { bd = d; best = b; }
    }
    return best;
  }
}

export const _internals = { buildGraph, buildRingRoute };
