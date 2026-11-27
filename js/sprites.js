/**
 * 角色像素精灵：程序化绘制，四方向 × 3 帧走路，外观 4 个可调项。
 * 尺寸 20×30，脚底在 (10, 30)。
 */
export const SPRITE_W = 20;
export const SPRITE_H = 30;

const HAIR = ['#2b2320', '#4a3226', '#7a4b2a', '#c98b46', '#8d8f96', '#d9d4c8', '#37415a', '#6b3f5e'];
const SHIRT = ['#e05c5c', '#e8a13c', '#e8d25c', '#6fbf73', '#4fa3c7', '#5d6fb4', '#9a6fc4', '#e8e4dc', '#48505c', '#c96f9a'];
const PANTS = ['#3b4250', '#2f4a63', '#4a4038', '#6b6f7a', '#7d5b3c', '#2c2c30'];
const SKIN = ['#f2c9a0', '#e3b083', '#c98d5e', '#a06b45'];

const HAIR_STYLE_COUNT = 4;

function px(ctx, x, y, w, h, color) {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

const OUTLINE = 'rgba(38,30,26,.55)';

/** 带 1px 描边的矩形 */
function pxo(ctx, x, y, w, h, color) {
  x = Math.round(x); y = Math.round(y); w = Math.round(w); h = Math.round(h);
  ctx.fillStyle = OUTLINE;
  ctx.fillRect(x - 1, y - 1, w + 2, h + 2);
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

/**
 * @param {CanvasRenderingContext2D} ctx
 * @param {'down'|'up'|'left'|'right'} dir
 * @param {number} frame 0 站立 1 迈左脚 2 迈右脚
 * @param {{hair:number,shirt:number,pants:number,skin:number}} look
 * @param {'stand'|'sit'|'ride'} pose 站 / 坐（长椅）/ 骑（自行车）
 */
export function drawCharacter(ctx, dir, frame, look, pose = 'stand') {
  const hairCol = HAIR[look.hair % HAIR.length];
  const shirtCol = SHIRT[look.shirt % SHIRT.length];
  const pantsCol = PANTS[look.pants % PANTS.length];
  const skinCol = SKIN[look.skin % SKIN.length];
  const hairStyle = Math.floor(look.hair / 2) % HAIR_STYLE_COUNT;

  // 地面阴影
  ctx.globalAlpha = 0.20;
  px(ctx, 4, 26, 12, 4, '#101318');
  ctx.globalAlpha = 1;

  const legSwing = frame === 0 ? 0 : (frame === 1 ? 2 : -1);
  const bob = frame === 0 ? 0 : 1;

  if (pose === 'sit') {
    drawSeatedLegs(ctx, dir, pantsCol, skinCol, frame);
  } else if (pose === 'ride') {
    drawRidingLegs(ctx, dir, pantsCol, frame, pantsCol);
  } else {
    // 腿（含描边）
    const l1 = Math.round(legSwing * 0.5);
    pxo(ctx, 6, 21 - l1, 3, 7 + legSwing, pantsCol);
    pxo(ctx, 11, 21 + l1, 3, 7 - legSwing, pantsCol);
    // 鞋
    px(ctx, 5, 28 - l1, 4, 2, '#2b2521');
    px(ctx, 10, 28 + l1, 4, 2, '#2b2521');
  }

  // 身体
  const bodyY = (pose === 'sit' ? 13 : pose === 'ride' ? 12 : 12) - bob;
  pxo(ctx, 5, bodyY, 10, 9, shirtCol);
  // 肩部亮面 / 下摆暗面
  px(ctx, 5, bodyY, 10, 2, shadeHex(shirtCol, 18));
  px(ctx, 5, bodyY + 7, 10, 2, shadeHex(shirtCol, -16));
  // 手臂
  const armY = bodyY + 2 + (frame === 1 ? 1 : 0);
  pxo(ctx, 3, armY, 2, 6, shadeHex(shirtCol, -6));
  pxo(ctx, 15, armY, 2, 6, shadeHex(shirtCol, -6));
  px(ctx, 3, armY + 6, 2, 2, skinCol);
  px(ctx, 15, armY + 6, 2, 2, skinCol);
  // 领口
  if (dir !== 'up') {
    px(ctx, 8, bodyY, 4, 1, 'rgba(255,255,255,.65)');
    px(ctx, 9, bodyY + 1, 2, 1, skinCol);
  }

  // 头
  const headY = 3;
  pxo(ctx, 4, headY, 12, 11, skinCol);
  // 耳朵
  if (dir === 'down' || dir === 'left') px(ctx, 3, headY + 4, 1, 3, shadeHex(skinCol, -12));
  if (dir === 'down' || dir === 'right') px(ctx, 16, headY + 4, 1, 3, shadeHex(skinCol, -12));

  // 头发
  drawHair(ctx, dir, hairStyle, hairCol, headY);

  // 五官
  const eyeY = headY + 6;
  if (dir === 'down') {
    px(ctx, 6, eyeY, 2, 2, '#241d1a');
    px(ctx, 12, eyeY, 2, 2, '#241d1a');
    px(ctx, 6, eyeY, 1, 1, 'rgba(255,255,255,.7)');
    px(ctx, 12, eyeY, 1, 1, 'rgba(255,255,255,.7)');
    px(ctx, 8, eyeY + 3, 4, 1, 'rgba(170,105,88,.55)');
  } else if (dir === 'left') {
    px(ctx, 5, eyeY, 2, 2, '#241d1a');
    px(ctx, 9, eyeY, 1, 2, 'rgba(36,29,26,.55)');
    px(ctx, 5, eyeY, 1, 1, 'rgba(255,255,255,.5)');
  } else if (dir === 'right') {
    px(ctx, 13, eyeY, 2, 2, '#241d1a');
    px(ctx, 10, eyeY, 1, 2, 'rgba(36,29,26,.55)');
    px(ctx, 13, eyeY, 1, 1, 'rgba(255,255,255,.5)');
  }
}

function drawHair(ctx, dir, style, color, headY) {
  const hi = shadeHex(color, 58);
  const lo = shadeHex(color, -14);
  if (dir === 'up') {
    // 后脑勺：整片头发 + 顶部高光
    px(ctx, 3, headY - 1, 14, 10, color);
    px(ctx, 3, headY - 1, 14, 2, hi);
    px(ctx, 3, headY + 8, 14, 2, lo);
    if (style === 1) px(ctx, 8, headY + 9, 4, 5, color);
    if (style === 2) px(ctx, 3, headY + 8, 14, 5, color);
    if (style === 3) { px(ctx, 3, headY + 8, 4, 4, color); px(ctx, 13, headY + 8, 4, 4, color); }
    return;
  }
  // 顶部
  px(ctx, 3, headY - 1, 14, 4, color);
  px(ctx, 3, headY - 1, 14, 2, hi);
  px(ctx, 3, headY + 2, 2, 3, color);
  px(ctx, 15, headY + 2, 2, 3, color);
  // 刘海
  if (style === 0) {
    px(ctx, 3, headY + 3, 14, 2, color);
    px(ctx, 3, headY + 5, 3, 2, color);
    px(ctx, 14, headY + 5, 3, 2, color);
  } else if (style === 1) {
    px(ctx, 3, headY + 3, 5, 3, color);
    px(ctx, 12, headY + 3, 5, 3, color);
    px(ctx, 9, headY + 3, 2, 1, color);
  } else if (style === 2) {
    px(ctx, 2, headY + 3, 16, 3, color);      // 齐刘海
    px(ctx, 2, headY + 6, 2, 6, color);
    px(ctx, 16, headY + 6, 2, 6, color);
  } else {
    px(ctx, 3, headY + 3, 4, 4, color);       // 中分
    px(ctx, 13, headY + 3, 4, 4, color);
    px(ctx, 10, headY, 2, 4, color);
  }
}

/** 坐姿：大腿向前，小腿垂下 */
function drawSeatedLegs(ctx, dir, pantsCol, skinCol, frame) {
  const knee = frame === 0 ? 0 : 1;
  if (dir === 'left' || dir === 'right') {
    const s = dir === 'right' ? 1 : -1;
    const baseX = s > 0 ? 10 : 4;
    // 大腿（水平向前）
    pxo(ctx, s > 0 ? 9 : 3, 21, 8, 4, pantsCol);
    // 小腿（垂下）
    pxo(ctx, s > 0 ? 15 : 2, 24 - knee, 3, 4, pantsCol);
    // 鞋
    px(ctx, s > 0 ? 15 : 1, 27 - knee, 4, 2, '#2b2521');
    return;
  }
  // 正面 / 背面：两条腿并着往前伸
  pxo(ctx, 5, 21, 4, 6, pantsCol);
  pxo(ctx, 11, 21, 4, 6, pantsCol);
  px(ctx, 4, 26, 5, 3, '#2b2521');
  px(ctx, 11, 26, 5, 3, '#2b2521');
}

/** 骑姿：膝盖弯在脚踏上，随帧踩踏 */
function drawRidingLegs(ctx, dir, pantsCol, frame) {
  const a = frame === 0 ? 0 : frame === 1 ? 2 : -2;
  if (dir === 'left' || dir === 'right') {
    pxo(ctx, dir === 'right' ? 9 : 3, 21, 7, 4, pantsCol);
    pxo(ctx, dir === 'right' ? 13 : 1, 24 - Math.abs(a) * 0.5, 3, 3, pantsCol);
    px(ctx, dir === 'right' ? 13 : 0, 26, 4, 2, '#2b2521');
    return;
  }
  pxo(ctx, 5, 20, 4, 4, pantsCol);
  pxo(ctx, 11, 20, 4, 4, pantsCol);
  pxo(ctx, 6 - (a > 0 ? 1 : 0), 23 + (a > 0 ? 1 : 0), 3, 4, pantsCol);
  pxo(ctx, 11 + (a < 0 ? 1 : 0), 23 + (a < 0 ? 1 : 0), 3, 4, pantsCol);
  px(ctx, 5, 26 + (a > 0 ? 1 : 0), 4, 2, '#2b2521');
  px(ctx, 11, 26 + (a < 0 ? 1 : 0), 4, 2, '#2b2521');
}

/* ---------------- 自行车 ---------------- */
export const BIKE_COLORS = ['#c94f4f', '#3f7fc4', '#e0a13c', '#59a86b', '#8a6fc4', '#4a5560'];

/**
 * 在 (x, y) 处画一辆自行车，(x, y) 是车轮着地线的中点。
 * 左右 = 正侧视；上下 = 侧视轻微倾斜（约 32°），这样两个轮子都看得见，
 * 比"正对镜头的窄条"更像一辆车。
 * @param {number} spin 车轮转角（弧度），用于踩踏滚动
 */
export function drawBike(ctx, x, y, dir, spin = 0, color = BIKE_COLORS[0]) {
  ctx.save();
  ctx.translate(x, y);
  if (dir === 'left') ctx.scale(-1, 1);
  else if (dir === 'up') ctx.rotate(-0.55);
  else if (dir === 'down') ctx.rotate(0.55);
  ctx.lineCap = 'round';

  // 地面阴影
  ctx.globalAlpha = 0.18;
  ctx.fillStyle = '#101318';
  ctx.beginPath();
  ctx.ellipse(0, 1.5, 14, 3.4, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;

  const wheel = (wx, wy) => {
    ctx.beginPath();
    ctx.arc(wx, wy, 5, 0, Math.PI * 2);
    ctx.strokeStyle = '#24292f';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(214,220,228,.85)';
    ctx.lineWidth = 1;
    for (let i = 0; i < 3; i++) {
      const a = spin + i * Math.PI / 3;
      ctx.beginPath();
      ctx.moveTo(wx - Math.cos(a) * 3.4, wy - Math.sin(a) * 3.4);
      ctx.lineTo(wx + Math.cos(a) * 3.4, wy + Math.sin(a) * 3.4);
      ctx.stroke();
    }
  };

  // 车轮
  wheel(-9, -1);
  wheel(9, -1);

  // 车架
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(-9, -1);
  ctx.lineTo(-2, -7);
  ctx.lineTo(6, -6);
  ctx.lineTo(9, -1);
  ctx.stroke();
  ctx.beginPath(); ctx.moveTo(-2, -7); ctx.lineTo(1, -1); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(1, -1); ctx.lineTo(7, -1); ctx.stroke();

  // 前叉 + 车把
  ctx.strokeStyle = shadeHex(color, -30);
  ctx.beginPath(); ctx.moveTo(6, -6); ctx.lineTo(9, -1); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(6, -6); ctx.lineTo(8, -10); ctx.stroke();
  ctx.strokeStyle = '#3a4048';
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(5, -10.5); ctx.lineTo(11, -10.5); ctx.stroke();

  // 车座 + 座杆
  ctx.fillStyle = '#2f353d';
  ctx.fillRect(-6, -10, 6, 3);
  ctx.fillStyle = '#4a5058';
  ctx.fillRect(-3.5, -9, 1.5, 3);

  // 脚踏（左右各一，这里只画近侧）
  ctx.fillStyle = '#4a5058';
  ctx.fillRect(0, -2.5, 3, 2);

  // 链条
  ctx.strokeStyle = 'rgba(60,66,74,.75)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(1.5, 0.5);
  ctx.lineTo(8.5, 0.5);
  ctx.stroke();

  ctx.restore();
}

function shadeHex(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  let r = (n >> 16) + amt, g = ((n >> 8) & 255) + amt, b = (n & 255) + amt;
  r = Math.max(0, Math.min(255, r)); g = Math.max(0, Math.min(255, g)); b = Math.max(0, Math.min(255, b));
  return `rgb(${r},${g},${b})`;
}

const cache = new Map();
const DIRS = ['down', 'left', 'right', 'up'];

export function getSprite(dir, frame, look, pose = 'stand') {
  const key = `${dir}|${frame}|${pose}|${look.hair}|${look.shirt}|${look.pants}|${look.skin}`;
  let c = cache.get(key);
  if (c) return c;
  c = document.createElement('canvas');
  c.width = SPRITE_W;
  c.height = SPRITE_H;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  drawCharacter(ctx, dir, frame, look, pose);
  cache.set(key, c);
  return c;
}

export function dirIndex(dir) {
  const i = DIRS.indexOf(dir);
  return i < 0 ? 0 : i;
}

/** 预览用：把角色画到给定 canvas 上放大显示 */
export function drawPreview(canvas, look, dir = 'down', scale = 6) {
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const f = Math.floor(Date.now() / 260) % 3;
  const spr = getSprite(dir, f, look);
  const w = SPRITE_W * scale, h = SPRITE_H * scale;
  ctx.drawImage(spr, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
}

export const LOOK_OPTIONS = {
  hair: HAIR.length,
  shirt: SHIRT.length,
  pants: PANTS.length,
  skin: SKIN.length,
};
export const LOOK_COLORS = { hair: HAIR, shirt: SHIRT, pants: PANTS, skin: SKIN };
