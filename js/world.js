/**
 * 世界数据入口：地图本体来自自动生成的地图模块，三版并存。
 *   默认 / ?map=xml → map-thu-xml.js （用户导出的 map.osm 直接提取，独立坐标系）
 *   ?map=osm        → map-thu-osm.js（Overpass 数据配准到官方坐标系）
 *   ?map=std        → map-thu.js    （官方底图矢量化）
 * 这里只保留通用工具与配色，方便以后换地图。
 */
const MAP_QUERY = typeof location !== 'undefined'
  ? new URLSearchParams(location.search).get('map') : null;
export const MAP_VARIANT = MAP_QUERY === 'std' ? 'std' : MAP_QUERY === 'osm' ? 'osm' : 'xml';

const {
  PPM, WORLD_W_M, WORLD_H_M, WORLD_W, WORLD_H, CELL,
  BUILDINGS, MAP, SPOTS, INTERIORS,
} = await import(
  MAP_VARIANT === 'osm' ? './map-thu-osm.js'
    : MAP_VARIANT === 'xml' ? './map-thu-xml.js'
      : './map-thu.js'
);

export { PPM, WORLD_W_M, WORLD_H_M, WORLD_W, WORLD_H, CELL, BUILDINGS, MAP, SPOTS, INTERIORS };

export const TREES_SEED = 20261101;

/** 确定性随机 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 屋顶/墙面配色（按建筑类型） */
const ROOF = {
  teach:    ['#aab3c0', '#8e97a6'],
  lab:      ['#a2aebb', '#8894a3'],
  office:   ['#b4b8bf', '#989ca4'],
  dorm:     ['#bb7a60', '#9d5f47'],
  canteen:  ['#c9a97c', '#ab8b60'],
  library:  ['#b3a487', '#94876d'],
  gym:      ['#93a6b9', '#788b9e'],
  hall:     ['#b89e7e', '#9a8061'],
  hospital: ['#d3d7d9', '#b6babc'],
  shop:     ['#c4a882', '#a68a67'],
  gate:     ['#d8d1bf', '#b9b2a0'],
};

export const SURFACE = {
  grass: '#8fbb7c', grassDark: '#7fab6c', grassLight: '#a3cc8f',
  asphalt: '#6f7378', asphaltDark: '#63676c', path: '#c0b294',
  plaza: '#d2c7ac', plazaLine: '#c3b79c',
  water: '#5aa0c0', waterDeep: '#4a8bab', waterLight: '#7bc0d8',
  track: '#b4595a', trackDark: '#9e4b4c', infield: '#7cb268',
  sand: '#d9c9a4',
};

/** 按官方地图的用地配色给屋顶上色，尽量贴近原图 */
const CLS_ROOF = {
  academic:  ['#a883b8', '#8b669c'],
  dorm:      ['#8ec4b7', '#6da79b'],
  residence: ['#dda552', '#bd853c'],
  sports:    ['#dcd05e', '#bcb043'],
};

export function roofOf(kind, levels, cls) {
  const pair = (cls && CLS_ROOF[cls]) || ROOF[kind] || ROOF.teach;
  return { top: pair[0], side: pair[1], levels: levels || 2 };
}

export function buildingRect(b) {
  return { x0: b.x * PPM, y0: b.y * PPM, x1: (b.x + b.w) * PPM, y1: (b.y + b.h) * PPM };
}

export function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = x1 + t * dx, cy = y1 + t * dy;
  return Math.hypot(px - cx, py - cy);
}

export function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/* ---------------- 区块坐标 ----------------
 * 把整张地图切成固定的方格，用来报位置：第(3,7)区块。
 * 现在是 8 × 5 = 40 块，每块 400m 见方。
 */
export const BLOCK_M = 400;
export const BLOCKS_X = Math.ceil(WORLD_W_M / BLOCK_M);
export const BLOCKS_Y = Math.ceil(WORLD_H_M / BLOCK_M);

/** 世界坐标（米）→ 区块序号，1 起 */
export function blockOf(xm, ym) {
  const i = Math.min(BLOCKS_X, Math.max(1, Math.floor(xm / BLOCK_M) + 1));
  const j = Math.min(BLOCKS_Y, Math.max(1, Math.floor(ym / BLOCK_M) + 1));
  return { i, j };
}

export function blockLabel(i, j) {
  return `第(${i},${j})区块`;
}

/** 世界坐标（米）→ 区块标签 */
export function blockAt(xm, ym) {
  const { i, j } = blockOf(xm, ym);
  return blockLabel(i, j);
}

/* ---------------- 热门传送点 ----------------
 * 顺序即展示优先级，第一个是主出生点（二校门）。
 * 缩略图完全缩小时只显示这些，传送列表的第一部分也用它们。
 */
export const HOT_SPOT_IDS = ['s2xm', 's0', 's1', 's3', 's7', 's13'];
export const HOT_SPOTS = HOT_SPOT_IDS
  .map((id) => SPOTS.find((s) => s.id === id))
  .filter(Boolean);

/** 传送点重要度：0 主出生点 / 1 热门 / 2 有名 / 3 补充点 */
export function spotTier(s) {
  if (s.id === HOT_SPOT_IDS[0]) return 0;
  if (HOT_SPOT_IDS.includes(s.id)) return 1;
  if (s.kind !== 'extra') return 2;
  return 3;
}
