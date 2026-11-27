/**
 * 建筑室内：按楼层程序化生成食堂平面（墙、门、档口、桌椅、楼梯），
 * 每层独立 0.5m 碰撞网格。坐标统一用「建筑局部米制」。
 */
import { PPM, mulberry32 } from './world.js';

const WALL = 1.1;       // 墙厚（米）
const DOOR = 5.0;       // 门宽（米）
const CELL = 0.5;       // 碰撞网格（米）

export class Interior {
  constructor(building, def) {
    this.b = building;
    this.def = def;
    this.floors = def.floors.map((f, i) => this.makeFloor(f, i));
    this.count = this.floors.length;
  }

  makeFloor(def, idx) {
    const w = this.b.w, h = this.b.h;
    const gw = Math.ceil(w / CELL), gh = Math.ceil(h / CELL);
    const grid = new Uint8Array(gw * gh);
    const mark = (x, y, ww, hh) => {
      const x0 = Math.max(0, Math.floor(x / CELL)), x1 = Math.min(gw - 1, Math.ceil((x + ww) / CELL) - 1);
      const y0 = Math.max(0, Math.floor(y / CELL)), y1 = Math.min(gh - 1, Math.ceil((y + hh) / CELL) - 1);
      for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) grid[yy * gw + xx] = 1;
    };

    // 四周墙体（南墙留门洞）
    const doorX0 = w / 2 - DOOR / 2, doorX1 = w / 2 + DOOR / 2;
    for (let x = 0; x < w; x += CELL) {
      mark(x, 0, CELL, WALL);                       // 北
      if (x + CELL < doorX0 || x > doorX1) mark(x, h - WALL, CELL, WALL);  // 南（留门）
    }
    for (let y = 0; y < h; y += CELL) {
      mark(0, y, WALL, CELL);
      mark(w - WALL, y, WALL, CELL);
    }

    const items = [];
    // 楼梯（东北角），三层以上每层都有
    const stairs = { x: w - 7.6, y: 1.8, w: 5.4, h: 4.6 };
    if (this.b.floors > 1 || (this.def.floors && this.def.floors.length > 1)) {
      // 楼梯本身可走，不加碰撞
    }

    // 档口/柜台：沿北墙一排
    const counter = { x: 1.9, y: 1.6, w: w - 3.8, h: 2.3 };
    items.push({ t: 'counter', ...counter });
    mark(counter.x, counter.y, counter.w, counter.h);

    // 桌椅：留出中央过道与档口前的排队区
    const rand = mulberry32(def.seed);
    const tables = [];
    const aisleX = w * 0.5;
    for (let ty = 8.2; ty < h - 6.0; ty += 5.6) {
      for (let tx = 3.6; tx < w - 4.6; tx += 5.6) {
        if (Math.abs(tx + 1.1 - aisleX) < 3.4) continue;       // 中央过道
        if (ty > h - 9 && Math.abs(tx + 1.1 - w / 2) < 4.6) continue;  // 门口
        if (tx > stairs.x - 1.6 && ty < stairs.y + stairs.h + 1.4) continue;
        const x = tx + (rand() - 0.5) * 0.5;
        const y = ty + (rand() - 0.5) * 0.5;
        tables.push({ x, y, w: 2.2, h: 1.8, v: rand() });
        mark(x, y, 2.2, 1.8);
      }
    }

    // 绿植
    const plants = [
      { x: 1.2, y: 1.0 }, { x: w - 2.0, y: h - 2.0 }, { x: 1.2, y: h - 2.0 },
    ];

    return {
      idx, name: def.name, layout: def.layout, tone: def.floor, wall: def.wall,
      w, h, grid, gw, gh, items, tables, stairs, plants, counter,
      doorX0, doorX1,
    };
  }

  get(i) { return this.floors[Math.max(0, Math.min(this.count - 1, i))]; }

  canStand(i, lx, ly, r = 0.85) {
    const f = this.get(i);
    const pts = [[0, 0], [-r, -r], [r, -r], [-r, r], [r, r], [0, -r], [0, r], [-r, 0], [r, 0]];
    for (const [dx, dy] of pts) {
      const x = lx + dx, y = ly + dy;
      if (x < 0 || y < 0 || x >= f.w || y >= f.h) return false;
      const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
      if (f.grid[cy * f.gw + cx] === 1) return false;
    }
    return true;
  }

  onStairs(i, lx, ly) {
    const s = this.get(i).stairs;
    return lx > s.x && lx < s.x + s.w && ly > s.y && ly < s.y + s.h;
  }

  doorInside() { const f = this.get(0); return { x: f.w / 2, y: f.h - WALL - 1.4 }; }
  stairsCenter(i) { const s = this.get(i).stairs; return { x: s.x + s.w / 2, y: s.y + s.h + 1.2 }; }

  /** 绘制（世界像素坐标，调用方已做相机变换） */
  draw(ctx, i, time) {
    const f = this.get(i);
    const b = this.b;
    const ox = b.x * PPM, oy = b.y * PPM;
    const S = (m) => m * PPM;

    // 被“掀掉屋顶”的切口：盖住屋顶外扩的部分
    ctx.fillStyle = 'rgba(28,25,20,.94)';
    ctx.fillRect(ox - S(0.8), oy - S(5.8), S(f.w) + S(1.6), S(f.h) + S(6.5));

    // 地面
    ctx.fillStyle = f.tone;
    ctx.fillRect(ox, oy, S(f.w), S(f.h));

    // 地砖
    ctx.save();
    ctx.beginPath(); ctx.rect(ox, oy, S(f.w), S(f.h)); ctx.clip();
    const tile = 1.0;
    for (let y = 0; y < f.h; y += tile) {
      for (let x = 0; x < f.w; x += tile) {
        const odd = ((x / tile | 0) + (y / tile | 0)) % 2 === 0;
        ctx.fillStyle = odd ? 'rgba(255,255,255,.10)' : 'rgba(0,0,0,.045)';
        ctx.fillRect(ox + S(x), oy + S(y), S(tile), S(tile));
      }
    }
    ctx.strokeStyle = 'rgba(90,80,62,.10)';
    ctx.lineWidth = 1;
    for (let x = 0; x <= f.w; x += 2) {
      ctx.beginPath(); ctx.moveTo(ox + S(x), oy); ctx.lineTo(ox + S(x), oy + S(f.h)); ctx.stroke();
    }
    for (let y = 0; y <= f.h; y += 2) {
      ctx.beginPath(); ctx.moveTo(ox, oy + S(y)); ctx.lineTo(ox + S(f.w), oy + S(y)); ctx.stroke();
    }

    // 档口台面
    const c = f.counter;
    ctx.fillStyle = '#8d6a49';
    ctx.fillRect(ox + S(c.x), oy + S(c.y), S(c.w), S(c.h));
    ctx.fillStyle = '#c8ced4';
    ctx.fillRect(ox + S(c.x), oy + S(c.y + c.h * 0.55), S(c.w), S(c.h * 0.45));
    ctx.fillStyle = 'rgba(255,255,255,.42)';
    ctx.fillRect(ox + S(c.x), oy + S(c.y + c.h * 0.55), S(c.w), 2);
    // 菜牌
    for (let k = 0; k < Math.floor(c.w / 2.4); k++) {
      const px = ox + S(c.x + 0.8 + k * 2.4);
      ctx.fillStyle = ['#e0b45a', '#cf7b52', '#7fae6a', '#c9c1a8'][k % 4];
      ctx.fillRect(px, oy + S(c.y + 0.5), S(1.5), S(0.55));
    }

    // 桌椅
    for (const t of f.tables) {
      const tx = ox + S(t.x), ty = oy + S(t.y), tw = S(t.w), th = S(t.h);
      // 卡座（长边两侧）
      ctx.fillStyle = '#6d5942';
      ctx.fillRect(tx + tw * 0.12, ty - S(0.55), tw * 0.34, S(0.5));
      ctx.fillRect(tx + tw * 0.54, ty - S(0.55), tw * 0.34, S(0.5));
      ctx.fillRect(tx + tw * 0.12, ty + th + S(0.05), tw * 0.34, S(0.5));
      ctx.fillRect(tx + tw * 0.54, ty + th + S(0.05), tw * 0.34, S(0.5));
      // 桌面
      ctx.fillStyle = t.v > 0.5 ? '#dccbaa' : '#cfbd9b';
      ctx.fillRect(tx, ty, tw, th);
      ctx.fillStyle = 'rgba(255,255,255,.24)';
      ctx.fillRect(tx, ty, tw, 2);
      ctx.fillStyle = 'rgba(0,0,0,.14)';
      ctx.fillRect(tx, ty + th - 2, tw, 2);
      // 托盘 / 餐盘
      if (t.v > 0.3) {
        ctx.fillStyle = '#b9543f';
        ctx.fillRect(tx + tw * 0.16, ty + th * 0.28, tw * 0.22, th * 0.34);
      }
      if (t.v > 0.62) {
        ctx.fillStyle = '#e6e0d2';
        ctx.fillRect(tx + tw * 0.5, ty + th * 0.3, tw * 0.2, th * 0.3);
      }
    }

    // 绿植
    for (const p of f.plants) {
      const px = ox + S(p.x + 0.6), py = oy + S(p.y + 0.6);
      ctx.fillStyle = 'rgba(0,0,0,.16)';
      ctx.beginPath(); ctx.ellipse(px + 2, py + 3, S(0.75), S(0.4), 0, 0, 7); ctx.fill();
      ctx.fillStyle = '#8a6a4a';
      ctx.fillRect(px - S(0.35), py, S(0.7), S(0.5));
      ctx.fillStyle = '#4f8f4f';
      ctx.beginPath(); ctx.arc(px, py - S(0.3), S(0.72), 0, 7); ctx.fill();
      ctx.fillStyle = '#63a963';
      ctx.beginPath(); ctx.arc(px - S(0.2), py - S(0.55), S(0.4), 0, 7); ctx.fill();
    }

    // 楼梯
    const st = f.stairs;
    ctx.fillStyle = '#9a9488';
    ctx.fillRect(ox + S(st.x), oy + S(st.y), S(st.w), S(st.h));
    for (let k = 0; k < 5; k++) {
      ctx.fillStyle = k % 2 ? 'rgba(255,255,255,.28)' : 'rgba(0,0,0,.12)';
      ctx.fillRect(ox + S(st.x), oy + S(st.y + k * st.h / 5), S(st.w), S(st.h / 5) - 1);
    }
    ctx.strokeStyle = 'rgba(60,55,45,.55)';
    ctx.lineWidth = 2;
    ctx.strokeRect(ox + S(st.x), oy + S(st.y), S(st.w), S(st.h));

    // 墙
    ctx.fillStyle = f.wall;
    ctx.fillRect(ox, oy, S(f.w), S(WALL));
    ctx.fillRect(ox, oy + S(f.h - WALL), S(f.doorX0), S(WALL));
    ctx.fillRect(ox + S(f.doorX1), oy + S(f.h - WALL), S(f.w - f.doorX1), S(WALL));
    ctx.fillRect(ox, oy, S(WALL), S(f.h));
    ctx.fillRect(ox + S(f.w - WALL), oy, S(WALL), S(f.h));

    // 侧墙窗
    for (let y = 2.4; y < f.h - 2.4; y += 3.4) {
      ctx.fillStyle = 'rgba(205,225,235,.75)';
      ctx.fillRect(ox + S(0.25), oy + S(y), S(0.6), S(1.8));
      ctx.fillRect(ox + S(f.w - WALL + 0.25), oy + S(y), S(0.6), S(1.8));
      ctx.fillStyle = 'rgba(255,255,255,.5)';
      ctx.fillRect(ox + S(0.25), oy + S(y), S(0.6), 2);
      ctx.fillRect(ox + S(f.w - WALL + 0.25), oy + S(y), S(0.6), 2);
    }

    // 墙顶高光
    ctx.fillStyle = 'rgba(255,255,255,.18)';
    ctx.fillRect(ox, oy, S(f.w), 2);
    ctx.fillRect(ox, oy, 2, S(f.h));

    // 门口地垫
    ctx.fillStyle = 'rgba(140,60,50,.55)';
    ctx.fillRect(ox + S(f.doorX0 + 0.6), oy + S(f.h - WALL - 1.0), S(DOOR - 1.2), S(0.9));

    ctx.restore();
  }
}
