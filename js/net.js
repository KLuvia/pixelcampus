/**
 * 网络层：WebSocket 客户端。位置 10Hz 上报（同 jlu.online 的节流思路），
 * 服务端广播 positions，客户端做插值。断线自动重连。
 */
export class Net {
  constructor(handlers) {
    this.h = handlers;
    this.ws = null;
    this.status = 'idle';
    this.lastSent = null;
    this.nextSendAt = 0;
    this.attempt = 0;
    this.hello = null;      // {name, look, x, y}
    this.closedByUser = false;
  }

  /** 发送任意消息（拉历史记录等） */
  send(obj) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try { this.ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  /** 开发者编辑场景后重算指纹，通知服务端立即对其他玩家做一致性检查 */
  updateSceneHash(hash) {
    const h = String(hash || '').slice(0, 24);
    if (this.hello) this.hello.sceneHash = h;
    return this.send({ t: 'scenehash', hash: h });
  }

  setStatus(s) {
    this.status = s;
    this.h.onStatus && this.h.onStatus(s);
  }

  connect(hello) {
    this.hello = hello || this.hello;
    if (!this.hello) return;
    this.closedByUser = false;
    this.setStatus(this.attempt ? 'reconnecting' : 'connecting');
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    let url = proto + location.host + '/ws';
    // file:// 本地直开时回退到本机
    if (location.protocol === 'file:') url = 'ws://localhost:3000/ws';
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      this.helloAt = performance.now();
      this.setStatus('online');
      ws.send(JSON.stringify({
        t: 'hello',
        name: this.hello.name,
        look: this.hello.look,
        x: Math.round(this.hello.x),
        y: Math.round(this.hello.y),
        dir: this.hello.dir || 'down',
        place: this.hello.place || 'thu',
        dev: !!this.hello.dev,
        variant: this.hello.variant || '',
        propsN: this.hello.propsN || 0,
        sceneHash: String(this.hello.sceneHash || '').slice(0, 24),
      }));
    };

    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      switch (m.t) {
        case 'welcome': this.h.onWelcome && this.h.onWelcome({ ...m, rtt: this.helloAt ? performance.now() - this.helloAt : 0 }); break;
        case 'enter': this.h.onEnter && this.h.onEnter(m.players); break;
        case 'leave': this.h.onLeave && this.h.onLeave(m.sid, m.count); break;
        case 'positions':
          if (m.tick) this.h.onServerTick && this.h.onServerTick(m.tick);
          this.h.onPositions && this.h.onPositions(m.entries);
          break;
        case 'sys': this.h.onSys && this.h.onSys(m.text); break;
        case 'chat': this.h.onChat && this.h.onChat(m.line); break;
        case 'chat:history': this.h.onChatHistory && this.h.onChatHistory(m); break;
        case 'count': this.h.onCount && this.h.onCount(m.count); break;
        case 'correct': this.h.onCorrect && this.h.onCorrect(m.x, m.y); break;
        case 'profile': this.h.onProfile && this.h.onProfile(m.player); break;
        case 'full': this.h.onFull && this.h.onFull(); break;
        case 'bike': this.h.onBike && this.h.onBike(m); break;
        case 'clock': this.h.onClock && this.h.onClock(m); break;
      }
    };

    ws.onclose = () => {
      this.ws = null;
      if (this.closedByUser) return;
      this.setStatus('offline');
      this.attempt++;
      const delay = Math.min(8000, 600 * Math.pow(1.6, this.attempt));
      setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => {};
  }

  reconnectWith(hello) {
    this.hello = hello;
    if (this.ws) { this.closedByUser = true; this.ws.close(); }
    this.attempt = 0;
    setTimeout(() => this.connect(hello), 60);
  }

  sendMove(x, y, dir, moving, pose = '') {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || this.status !== 'online') return;
    const now = performance.now();
    if (now < this.nextSendAt) return;
    const msg = { t: 'move', x: Math.round(x), y: Math.round(y), dir, moving: !!moving, pose };
    const l = this.lastSent;
    if (l && l.x === msg.x && l.y === msg.y && l.dir === msg.dir && l.moving === msg.moving && l.pose === msg.pose) return;
    ws.send(JSON.stringify(msg));
    this.lastSent = msg;
    this.nextSendAt = now + 100;      // 10Hz
  }

  sendChat(text) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || this.status !== 'online') return false;
    ws.send(JSON.stringify({ t: 'chat', text }));
    return true;
  }

  sendLook(look) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ t: 'look', look }));
  }

  /** 传送（小地图选点） */
  teleport(x, y) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ t: 'teleport', x: Math.round(x), y: Math.round(y) }));
  }

  /** 切换场所：thu / 建筑id:楼层 */
  setPlace(place) {
    if (this.hello) this.hello.place = place;
    this.place = place;
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ t: 'place', place }));
  }
}
