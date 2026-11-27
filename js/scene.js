/**
 * 场景物文档（树 + 花草 / 长椅 / 自行车 / 街景小品）
 *
 * 旧行为：每个客户端进页面时按固定种子现场生成一遍；只要代码、地图或
 * 覆盖层有一处不同，整张图的路障/花草就会错位。
 *
 * 新行为：第一次进入时生成一次并 POST 到 public/data/scene[变体].json，
 * 之后所有客户端（含每次 start.bat 启动）都读同一份文件，不再现场生成。
 * 开发者编辑器对树/场景物的增删改也直接写回这份文档。
 *
 * 文档结构：
 *   { version, variant, createdAt, trees:[{eid,x,y,s,seed,kind,hidden?}],
 *     props:[{eid,kind,x,y,...,removed?}],
 *     npcs:[{eid,kind,x(米),y(米),dir,name,say,fixed,look,seed,removed?}] }
 *   - eid 是编辑器的稳定句柄（不随数组下标变化）
 *   - removed 表示开发者删除；hidden 只用于隐藏树
 *   - 自行车的 taken/hidden 属于运行时状态（被谁骑走），一律不写进文档
 */
import { MAP_VARIANT } from './world.js';

const SUFFIX = MAP_VARIANT === 'std' ? '' : '-' + MAP_VARIANT;
const FILE = '/data/scene' + SUFFIX + '.json';
const API = '/api/scene?variant=' + MAP_VARIANT;
const VERSION = 3;

let doc = null;
let fromFile = false;

/** 数组下标不能当 id：删除一项会整体错位，所以每条都带一个稳定的 eid */
function normalize(d) {
  let ti = 0, pi = 0, bi = 0, ni = 0;
  d.version = VERSION;
  d.variant = MAP_VARIANT;
  d.trees = (Array.isArray(d.trees) ? d.trees : []).filter((t) => t && Number.isFinite(t.x) && Number.isFinite(t.y)).map((t) => {
    const q = { ...t, eid: t.eid || ('t' + ti++) };
    q.s = Number.isFinite(+q.s) ? +q.s : 1;
    q.seed = Number.isFinite(+q.seed) ? +q.seed : 0;
    q.kind = q.kind || 'round';
    return q;
  });
  d.props = (Array.isArray(d.props) ? d.props : []).filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y)).map((p) => {
    const q = { ...p, eid: p.eid || ('p' + pi++) };
    delete q.taken;
    if (q.kind === 'bike') {
      q.id = q.id || ('bk' + bi++);
      q.home = q.home || { x: q.x, y: q.y, ang: q.ang || 0 };
      delete q.hidden;      // 被骑走的隐藏是运行时状态，不持久化
    }
    return q;
  });
  // 旧版文档没有 npcs 字段：视为空数组，等 NPC 生成后补进去（不重生成整张场景）
  d.npcs = (Array.isArray(d.npcs) ? d.npcs : []).filter((n) => n && Number.isFinite(n.x) && Number.isFinite(n.y)).map((n) => {
    const q = { ...n, eid: n.eid || ('n' + ni++) };
    q.kind = q.kind || 'student';
    q.name = q.name || '';
    q.say = q.say || '';
    q.fixed = !!q.fixed;
    q.x = +q.x; q.y = +q.y;
    q.dir = q.dir || 'down';
    return q;
  });
  return d;
}

/** 启动时读取；文件不存在 / 损坏时返回 null，由 WorldRenderer 现场生成 */
export async function loadSceneDoc() {
  try {
    const r = await fetch(FILE, { cache: 'no-store' });
    if (r.ok) {
      const d = await r.json();
      if (d && Array.isArray(d.trees) && Array.isArray(d.props)) {
        doc = normalize(d);
        fromFile = true;
        return doc;
      }
    }
  } catch { /* 没有文档就生成 */ }
  doc = null;
  fromFile = false;
  return null;
}

/** 首次运行：把现场生成的结果接管为正式文档 */
export function adoptGenerated(trees, props, npcs = []) {
  doc = normalize({
    version: VERSION,
    variant: MAP_VARIANT,
    createdAt: new Date().toISOString(),
    trees: trees.map((t) => ({ ...t })),
    props: props.map((p) => ({ ...p })),
    npcs: npcs.map((n) => ({ ...n })),
  });
  fromFile = false;
  return doc;
}

/** 旧场景文档升级：把当前生成的 NPC 序列补进文档（不重生成树和场景物） */
export function adoptNpcs(entries) {
  if (!doc) return null;
  if (!doc.npcs || !doc.npcs.length) {
    doc.npcs = normalize({ npcs: entries.map((n) => ({ ...n })) }).npcs;
  }
  return doc.npcs;
}

export function sceneDoc() { return doc; }
export function sceneFromFile() { return fromFile; }
export function sceneFile() { return 'scene' + SUFFIX + '.json'; }

/** 编辑器新增对象时取一个不重复的 eid / 自行车 id */
export function nextEid(prefix) {
  if (!doc) return prefix + '0';
  const arr = prefix === 't' ? doc.trees : prefix === 'n' ? (doc.npcs || []) : doc.props;
  let i = 0;
  const used = new Set(arr.map((q) => q.eid));
  while (used.has(prefix + i)) i++;
  return prefix + i;
}
export function nextBikeId() {
  if (!doc) return 0;
  let max = -1;
  for (const p of doc.props) {
    if (p.kind !== 'bike' || !p.id) continue;
    const n = Number(String(p.id).replace(/^bk/, ''));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max + 1;
}

/** 保存当前文档到服务端（同一份文件，start.bat 下次启动直接读） */
export async function saveSceneDoc() {
  if (!doc) throw new Error('场景文档尚未初始化');
  const r = await fetch(API, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(doc),
  });
  if (!r.ok) throw new Error('场景文档保存失败（HTTP ' + r.status + '）');
  let info = null;
  try { info = await r.json(); } catch { info = null; }
  fromFile = true;
  return info || {};
}
