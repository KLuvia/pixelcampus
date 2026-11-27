/**
 * 统一交互/对话系统：场景物和 NPC 都走这里。
 * 规则：
 *   - 面板只有一个（#note），按 F 打开；
 *   - 人一走动、离开交互对象（>70px）立刻关闭，不等倒计时；
 *   - NPC 可以有选项，选了跳到下一个节点；节点 go 为 null 就结束。
 */
import { objectLine, objectName } from './objects.js';

export const NPC_LABEL = {
  student: '同学', teacher: '老师', uncle: '看车大爷', guard: '保安',
  cleaner: '保洁阿姨', runner: '跑步的同学', flyer: '社团同学',
  sitter: '坐着的同学', boardTeacher: '看通知的老师',
};

const pick = (arr, seed) => {
  if (typeof arr === 'string') return arr;
  const i = Math.floor(Math.abs(seed) * 997) % arr.length;
  return arr[i];
};

/* ---------------- 对话内容 ---------------- */
export const NPC_DIALOGS = {
  uncle: {
    root: {
      text: [
        '这些车啊，一天得摆三回。停得横七竖八的，都挡着道了。',
        '小伙子，让一下——这辆我推走。',
        '你要骑就骑，骑完给我放回来，别往草地上扔。',
      ],
      options: [
        { label: '这些车都是您一辆辆摆的？', go: 'a1' },
        { label: '一天能收多少辆？', go: 'a2' },
        { label: '我帮您搬一辆吧', go: 'a3' },
        { label: '那您先忙', go: null },
      ],
    },
    a1: { text: '摆啊。看着不顺眼就摆。摆整齐了，学生找车也好找。', options: [
      { label: '那还真挺费工夫的', go: 'a1b' },
      { label: '不打扰您了', go: null },
    ] },
    a1b: { text: '费啥工夫，顺手的事。你别把车骑进楼里就行。', options: [{ label: '记住了', go: null }] },
    a2: { text: '说不准。天好的日子三十来辆，下雨天没人骑，我就坐这儿歇着。', options: [
      { label: '那今天算多还是少？', go: 'a2b' },
      { label: '辛苦', go: null },
    ] },
    a2b: { text: '今天？今天多。你看这一排，都是刚上课那会儿扔下的。', options: [{ label: '确实挺乱', go: null }] },
    a3: { text: '哎哟，那可谢谢你了。就那辆蓝的，往那边框里挪一下就行。', options: [
      { label: '（帮他把车挪进框里）', go: 'a3b' },
      { label: '我随口一说……', go: 'a3c' },
    ] },
    a3b: { text: '不错不错，有你这样的学生就好了。', options: [{ label: '举手之劳', go: null }] },
    a3c: { text: '哈哈，我就知道。行了，你逛你的去吧。', options: [{ label: '再见', go: null }] },
  },

  flyer: {
    root: {
      text: ['同学！社团招新了解一下？扫码进群就行！', '同学，加个群吧，就占用你一分钟。'],
      options: [
        { label: '什么社团？', go: 'b1' },
        { label: '已经加过了', go: 'b2' },
        { label: '不好意思赶时间', go: null },
      ],
    },
    b1: { text: '天文社！每周五晚上在理科楼楼顶看星星，有设备，不用自己带望远镜。', options: [
      { label: '真的能看到星星？', go: 'b1b' },
      { label: '听着不错，我看看时间', go: null },
    ] },
    b1b: { text: '天气好的时候能。上周还看到了木星和它的四颗卫星——虽然冷得够呛。', options: [
      { label: '那给我一张传单吧', go: 'b1c' },
      { label: '下次一定', go: null },
    ] },
    b1c: { text: '拿着！上面有群二维码，加的时候写"天文社招新"就行。', options: [{ label: '谢谢', go: null }] },
    b2: { text: '那也行，那……要不要再拉个室友？', options: [
      { label: '我问问看', go: null },
      { label: '不了不了', go: null },
    ] },
  },

  student: {
    root: {
      text: ['同学好。', '这节在三教，我快迟到了，先走了啊。', '今天食堂的糖醋排骨不错，去晚了就没了。'],
      options: [
        { label: '问一下，图书馆怎么走？', go: 'lib' },
        { label: '随便聊两句', go: 'chat' },
        { label: '好，不打扰了', go: null },
      ],
    },
    lib: { text: '往东走，过了大草坪右转，那几栋灰顶连着的就是图书馆。', options: [{ label: '谢谢', go: null }] },
    chat: {
      text: ['最近作业是真的多。', '听说周末大礼堂有演出，你去吗？', '我在等室友，他还在宿舍躺着。'],
      options: [
        { label: '演出是什么？', go: 'chat2' },
        { label: '那我先走了', go: null },
      ],
    },
    chat2: { text: '校园歌手大赛决赛。去年决赛挤不进去，今年打算提前一小时去占位。', options: [{ label: '祝你好运', go: null }] },
  },

  teacher: {
    root: {
      text: ['同学，借过一下。', '这栋楼的电梯下午检修，走楼梯吧。', '论文改到第三稿了，还在改。'],
      options: [
        { label: '老师，这栋楼怎么走？', go: 'c1' },
        { label: '老师辛苦了', go: null },
      ],
    },
    c1: { text: '从这儿往里走，尽头左转。走廊里贴着平面图。', options: [{ label: '好的，谢谢老师', go: null }] },
  },

  guard: {
    root: {
      text: ['校门这边不能停车。', '同学，刷卡进。', '今天查得严，外卖得在外面等着。'],
      options: [
        { label: '请问二校门怎么走？', go: 'g1' },
        { label: '辛苦了', go: null },
      ],
    },
    g1: { text: '往里走，看到大草坪那条轴线就是。走路十分钟吧。', options: [{ label: '谢谢', go: null }] },
  },

  cleaner: {
    root: {
      text: ['小心地滑。', '刚扫完，风一吹又是叶子。', '这边垃圾桶满了，我去换一下。'],
      options: [
        { label: '每天都这么早吗？', go: 'k1' },
        { label: '辛苦了', go: null },
      ],
    },
    k1: { text: '五点多就开始了。等你们上课的时候，路上差不多就扫完一遍了。', options: [{ label: '真的辛苦', go: null }] },
  },

  runner: {
    root: {
      text: ['……呼……呼……', '（他点了点头，继续跑）', '还有三圈。'],
      options: [
        { label: '一起跑两圈？', go: 'r1' },
        { label: '加油', go: null },
      ],
    },
    r1: { text: '来啊，跟着我配速就行，别一上来就冲。', options: [{ label: '那我先跑一圈试试', go: null }] },
  },

  boardTeacher: {
    root: {
      text: ['这张通知……时间又改了。', '（她正对着告示牌拍照）', '你看看，这上面的电话是不是写错了？'],
      options: [
        { label: '帮您看看', go: 't1' },
        { label: '不打扰您了', go: null },
      ],
    },
    t1: { text: '哦，是六二七不是六二一。行，我回去让他们重印。谢谢你啊。', options: [{ label: '不客气', go: null }] },
  },

  sitter: {
    root: {
      text: ['（同学抬起头，往旁边挪了挪）', '这位置晒不到太阳，挺舒服的。', '你要是累了就坐会儿，我不介意。'],
      options: [{ label: '那我坐旁边', go: null }, { label: '不打扰了', go: null }],
    },
  },
};

export const COUPLE_LINE = '还是安安静静吃狗粮，不打扰他们了比较好。';

/* ---------------- 面板控制 ---------------- */
const el = () => document.getElementById('note');
const titleEl = () => document.getElementById('note-title');
const bodyEl = () => document.getElementById('note-body');
const optsEl = () => document.getElementById('note-options');

let cur = null;   // { kind, anchor:{x,y}, node, title, source }

function renderNode(node, title) {
  titleEl().textContent = title;
  bodyEl().textContent = typeof node.text === 'string' ? node.text : pickText(node.text);
  const box = optsEl();
  box.innerHTML = '';
  if (!node.options || !node.options.length) {
    box.hidden = true;
  } else {
    box.hidden = false;
    for (const o of node.options) {
      const b = document.createElement('button');
      b.className = 'note-opt';
      b.textContent = o.label;
      b.addEventListener('click', () => {
        if (!o.go) { closeDialog(); return; }
        const next = cur.tree[o.go];
        if (!next) { closeDialog(); return; }
        cur.node = next;
        renderNode(next, cur.title);
      });
      box.appendChild(b);
    }
  }
  el().hidden = false;
}

let textTick = 0;
function pickText(t) { return t[Math.floor(Math.random() * t.length)]; }

/** 打开 NPC 对话 */
export function openNpcDialog(npc, label) {
  const title = npc.name || label;
  let tree;
  if (npc.say) {
    // 开发者编辑器给这个 NPC 单独写了台词：用「;」「；」或换行分句
    const lines = String(npc.say).split(/[;；\n]/).map((s) => s.trim()).filter(Boolean);
    tree = { root: { text: lines.length ? lines : ['……'], options: [{ label: '再见', go: null }] } };
  } else {
    tree = NPC_DIALOGS[npc.idleKind || npc.kind] || NPC_DIALOGS.student;
  }
  cur = { kind: 'npc', anchor: { x: npc.x, y: npc.y }, node: tree.root, title, tree };
  renderNode(tree.root, title);
}

/** 打开场景物旁白 */
export function openPropDialog(prop) {
  const n = (prop.dialogTick = (prop.dialogTick || 0) + 1);
  const text = objectLine(prop.kind, Math.floor((prop.seed || 0) * 997) + n - 1);
  const node = { text, options: null };
  cur = { kind: 'prop', anchor: { x: prop.x * 5, y: prop.y * 5 }, node, title: objectName(prop.kind), tree: {} };
  renderNode(node, cur.title);
  return n;
}

/** 纯文字提示（比如情侣长椅） */
export function openInfo(title, text, anchor) {
  const node = { text, options: null };
  cur = { kind: 'info', anchor: anchor || null, node, title, tree: {} };
  renderNode(node, title);
}

export function closeDialog() {
  cur = null;
  el().hidden = true;
}

export function dialogOpen() { return !!cur; }

/** 每帧检查：人走远了就立刻关掉 */
export function updateDialog(px, py) {
  if (!cur) return;
  if (!cur.anchor) return;
  const d = Math.hypot(px - cur.anchor.x, py - cur.anchor.y);
  if (d > 70) closeDialog();
}

export function currentAnchor() { return cur && cur.anchor; }
