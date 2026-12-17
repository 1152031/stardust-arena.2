'use strict';
/**
 * Stardust Arena — 伺服器
 * 伺服器權威 (server-authoritative)：所有移動、碰撞、吞噬都在這裡計算，
 * 客戶端只送出「方向」「衝刺按住中」「分裂」指令，並顯示伺服器傳來的畫面快照。
 *
 * 一位玩家 (actor) 底下有一個或多個「細胞」(cell)。
 * 檔案由上到下：參數 → 狀態與工具 → 行為 → 每幀更新 → 傳送快照 → 連線 → 啟動
 */
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { START_MASS, radiusOf, speedOf, viewZoom } = require('./public/shared');

const PORT = process.env.PORT || 3000;
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  perMessageDeflate: false,   // 人多時省 CPU
  pingInterval: 10000,
  pingTimeout: 15000
});
app.use(express.static(path.join(__dirname, 'public')));

// ───────────── 遊戲參數（想調整手感就改這裡）─────────────
const WORLD = 7000;        // 地圖邊長
const TICK_RATE = 30;      // 每秒更新次數
const SEND_EVERY = 2;      // 每幾次更新送一次畫面 (30/2 = 15 Hz)
const MAX_DUST = 2000;     // 場上星塵數量（跟著地圖面積調整）
const MAX_PLAYERS = 200;   // 同時在線上限，超過會顯示「伺服器已滿」
const HOLE_COUNT = 5;      // 黑洞數量
const HOLE_CORE = 70;      // 黑洞核心半徑
const HOLE_PULL = 380;     // 黑洞引力範圍

const MAX_CELLS = 16;      // 一個玩家最多幾個細胞
const SPLIT_MIN = 40;      // 細胞質量要達到這個數字才能分裂
const SPLIT_SPEED = 720;   // 分裂時新細胞的初速
const MERGE_BASE = 8;      // 分裂後至少幾秒才能合體
const DASH_MIN = 25;       // 總質量低於這個數字就無法衝刺
const DASH_MULT = 1.9;     // 衝刺時的速度倍率
const DASH_DRAIN = 0.05;   // 衝刺時每秒損失的質量比例
const CHAT_HISTORY = 40;   // 保留幾則聊天紀錄給新加入的人

// 客戶端視野的一半（含緩衝），用來決定要送哪些東西給玩家
const VIEW_W = 960, VIEW_H = 540, VIEW_PAD = 150;

// ───────────── 工具與狀態 ─────────────
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const actors = new Map();   // socket id -> 玩家（只存活著的玩家，死了就移除）
const holes = [];
const chatHistory = [];
let dust = [];              // {x, y, v(價值), h(色相)}
let cellSeq = 0;
let sendCount = 0;

// 星塵的空間索引（格子）：人多地圖大時，只查附近的格子，不用掃全部星塵
const GRID = 250;
const GCOLS = Math.ceil(WORLD / GRID) + 1;
const grid = Array.from({ length: GCOLS * GCOLS }, () => []);
const gridIdx = v => clamp(Math.floor(v / GRID), 0, GCOLS - 1);

function rebuildGrid() {
  for (const g of grid) g.length = 0;
  for (const d of dust) grid[gridIdx(d.y) * GCOLS + gridIdx(d.x)].push(d);
}
function forDustNear(x0, y0, x1, y1, fn) {
  for (let gy = gridIdx(y0); gy <= gridIdx(y1); gy++) {
    for (let gx = gridIdx(x0); gx <= gridIdx(x1); gx++) {
      for (const d of grid[gy * GCOLS + gx]) fn(d);
    }
  }
}

// ───────────── 星塵 ─────────────
function addDust(x, y, v, h) {
  dust.push({ x: clamp(x, 20, WORLD - 20), y: clamp(y, 20, WORLD - 20), v, h });
}

function randomDust() {
  const star = Math.random() < 0.04; // 4% 機率是高價值「亮星」
  addDust(rand(30, WORLD - 30), rand(30, WORLD - 30), star ? 4 : 1, star ? 50 : Math.floor(rand(170, 320)));
}

// 在 (x, y) 附近撒出總價值 total 的星塵
function dropDust(x, y, r, hue, total) {
  const n = clamp(Math.floor(total / 4), 3, 24);
  for (let i = 0; i < n; i++) {
    const ang = rand(0, Math.PI * 2);
    const d = rand(0, r * 1.3);
    addDust(x + Math.cos(ang) * d, y + Math.sin(ang) * d, total / n, hue);
  }
}

// 衝刺掉下來的質量，變成身後的星塵
function dropTrail(a) {
  const c = summarize(a).big;
  const r = radiusOf(c.mass);
  const n = 3;
  for (let i = 0; i < n; i++) {
    const back = r * (1.2 + i * 0.9);
    addDust(
      c.x - Math.cos(a.ang) * back + rand(-8, 8),
      c.y - Math.sin(a.ang) * back + rand(-8, 8),
      a.trail / n, a.hue
    );
  }
  a.trail = 0;
}

// ───────────── 玩家與細胞 ─────────────
function newCell(x, y, mass) {
  // v = 移動速度、bv = 分裂衝力（會很快衰減）
  return { id: ++cellSeq, x, y, vx: 0, vy: 0, bvx: 0, bvy: 0, mass, mergeT: 0, dead: false };
}

function totalMass(a) {
  return a.cells.reduce((t, c) => t + c.mass, 0);
}

// 質量加權的中心、散開程度、最大的細胞
function summarize(a) {
  let total = 0, cx = 0, cy = 0, big = a.cells[0];
  for (const c of a.cells) {
    total += c.mass; cx += c.x * c.mass; cy += c.y * c.mass;
    if (c.mass > big.mass) big = c;
  }
  cx /= total; cy /= total;
  let spread = 0;
  for (const c of a.cells) spread = Math.max(spread, Math.hypot(c.x - cx, c.y - cy));
  return { total, cx, cy, spread, big };
}

function randomSpot() {
  let x = 0, y = 0;
  for (let i = 0; i < 25; i++) {
    x = rand(250, WORLD - 250);
    y = rand(250, WORLD - 250);
    if (holes.every(h => Math.hypot(h.x - x, h.y - y) > HOLE_PULL + 60)) break;
  }
  return { x, y };
}

function createActor(id, name, sock) {
  const spot = randomSpot();
  const a = {
    id, name, sock,
    cells: [newCell(spot.x, spot.y, START_MASS)],
    ang: rand(0, Math.PI * 2), str: 0,           // 移動方向與力道 (0~1)
    hue: Math.floor(rand(0, 360)),
    shield: 3, splitCd: 0,                       // 出生護盾秒數、分裂冷卻
    dashHeld: false, dashing: false, trail: 0,
    chat: '', chatT: 0,                          // 頭上的對話泡泡
    kills: 0, lastTotal: START_MASS, lastBy: null
  };
  actors.set(id, a);
  return a;
}

const emitOnline = () => io.emit('online', actors.size);

function say(a, text, secs) {
  a.chat = text;
  a.chatT = secs;
}

// ───────────── 行為 ─────────────
// 分裂：每個質量夠大的細胞一分為二，新細胞朝目前方向衝出去
function split(a) {
  if (a.splitCd > 0) return;
  const cx = Math.cos(a.ang), cy = Math.sin(a.ang);
  const bigFirst = a.cells.slice().sort((p, q) => q.mass - p.mass);
  let did = false;
  for (const c of bigFirst) {
    if (a.cells.length >= MAX_CELLS) break;
    if (c.mass < SPLIT_MIN) continue;
    c.mass /= 2;
    const r = radiusOf(c.mass);
    const n = newCell(c.x + cx * r * 0.6, c.y + cy * r * 0.6, c.mass);
    n.bvx = cx * SPLIT_SPEED;
    n.bvy = cy * SPLIT_SPEED;
    n.vx = c.vx; n.vy = c.vy;
    c.mergeT = n.mergeT = MERGE_BASE + c.mass * 0.03;
    a.cells.push(n);
    did = true;
  }
  if (did) a.splitCd = 0.25;
}

function killActor(a) {
  if (!actors.delete(a.id)) return; // 已經處理過了
  const by = a.lastBy || { name: '未知', actor: null };
  if (by.actor) by.actor.kills++;
  io.emit('feed', {
    text: by.actor ? `${by.name} 吃掉了 ${a.name}` : `${a.name} 掉進${by.name}了`
  });
  a.sock.emit('dead', { by: by.name, mass: Math.round(a.lastTotal), kills: a.kills });
  emitOnline();
}

// 清掉死掉的細胞；一個細胞都不剩的玩家就是死了
function reapDead() {
  for (const a of [...actors.values()]) {
    a.cells = a.cells.filter(c => !c.dead);
    if (a.cells.length === 0) killActor(a);
  }
}

// ───────────── 每幀更新 ─────────────
// 黑洞引力與撞擊。回傳 false 代表這個細胞被黑洞吞掉了。
function applyHoles(a, c, r, dt) {
  for (const h of holes) {
    const dx = h.x - c.x, dy = h.y - c.y;
    const d = Math.hypot(dx, dy);
    if (d < 1) continue;
    if (d < HOLE_PULL) {
      const f = 1 - d / HOLE_PULL;
      const acc = 900 * f * f / (1 + c.mass / 250);
      c.vx += dx / d * acc * dt;
      c.vy += dy / d * acc * dt;
    }
    if (a.shield <= 0 && d < HOLE_CORE * 0.8 + r * 0.15) {
      const before = c.mass;
      c.mass *= 0.65;
      dropDust(c.x, c.y, r, a.hue, (before - c.mass) * 0.5);
      if (c.mass < 12) {
        c.dead = true;
        a.lastBy = { name: '黑洞', actor: null };
        return false;
      }
      c.vx = -dx / d * 800;
      c.vy = -dy / d * 800;
      a.shield = 1.5;
    }
  }
  return true;
}

function eatDust(c, r) {
  const rr = r + 4;
  forDustNear(c.x - rr, c.y - rr, c.x + rr, c.y + rr, d => {
    if (d.dead) return;
    const dx = d.x - c.x, dy = d.y - c.y;
    if (dx * dx + dy * dy < rr * rr) {
      c.mass = Math.min(8000, c.mass + d.v);
      d.dead = true;
    }
  });
}

function updateCell(a, c, dt) {
  c.mergeT = Math.max(0, c.mergeT - dt);
  if (c.mass > 60) c.mass -= c.mass * 0.004 * dt; // 太肥會慢慢縮水
  if (a.dashing) {
    const lose = c.mass * DASH_DRAIN * dt;
    c.mass -= lose;
    a.trail += lose;
  }

  const r = radiusOf(c.mass);
  const sp = speedOf(c.mass) * (a.dashing ? DASH_MULT : 1);
  const k = 1 - Math.exp(-dt * (a.dashing ? 10 : 5));
  c.vx += (Math.cos(a.ang) * a.str * sp - c.vx) * k;
  c.vy += (Math.sin(a.ang) * a.str * sp - c.vy) * k;

  if (!applyHoles(a, c, r, dt)) return;

  c.bvx *= Math.exp(-dt * 5); // 分裂的衝力很快衰減
  c.bvy *= Math.exp(-dt * 5);
  c.x = clamp(c.x + (c.vx + c.bvx) * dt, r, WORLD - r);
  c.y = clamp(c.y + (c.vy + c.bvy) * dt, r, WORLD - r);
  eatDust(c, r);
}

// 自己的細胞之間：冷卻中互相推開，冷卻結束就慢慢靠近並合體
function mergeOwnCells(a, dt) {
  const cs = a.cells;
  for (let i = 0; i < cs.length; i++) {
    for (let j = i + 1; j < cs.length; j++) {
      const p = cs[i], q = cs[j];
      if (p.dead || q.dead) continue;
      let dx = q.x - p.x, dy = q.y - p.y;
      let d = Math.hypot(dx, dy);
      if (d < 0.01) { dx = 1; dy = 0; d = 0.01; }
      const rp = radiusOf(p.mass), rq = radiusOf(q.mass);
      const nx = dx / d, ny = dy / d;
      if (p.mergeT > 0 || q.mergeT > 0) {
        const min = rp + rq;
        if (d < min) {
          const push = (min - d) / 2;
          p.x -= nx * push; p.y -= ny * push;
          q.x += nx * push; q.y += ny * push;
        }
      } else if (d < Math.max(rp, rq) * 0.8) {
        const big = p.mass >= q.mass ? p : q;
        const small = big === p ? q : p;
        big.mass = Math.min(8000, big.mass + small.mass);
        small.dead = true;
      } else {
        const pull = Math.min(d, 80 * dt) * 0.5;
        p.x += nx * pull; p.y += ny * pull;
        q.x -= nx * pull; q.y -= ny * pull;
      }
    }
  }
}

function updateActor(a, dt) {
  a.shield = Math.max(0, a.shield - dt);
  a.splitCd = Math.max(0, a.splitCd - dt);
  a.chatT = Math.max(0, a.chatT - dt);
  if (a.chatT === 0) a.chat = '';

  a.lastTotal = totalMass(a);
  // 按住才衝刺：放開就停；質量太低也無法衝刺
  a.dashing = a.dashHeld && a.lastTotal >= DASH_MIN;

  for (const c of a.cells) updateCell(a, c, dt);
  if (a.trail >= 2.5) dropTrail(a);
  mergeOwnCells(a, dt);
  a.cells = a.cells.filter(c => !c.dead);
}

function moveHoles(dt) {
  for (const h of holes) {
    h.x += h.vx * dt;
    h.y += h.vy * dt;
    if (h.x < 400 || h.x > WORLD - 400) { h.vx *= -1; h.x = clamp(h.x, 400, WORLD - 400); }
    if (h.y < 400 || h.y > WORLD - 400) { h.vy *= -1; h.y = clamp(h.y, 400, WORLD - 400); }
  }
}

// 吞噬判定：大的細胞蓋住小的細胞 (質量差 15% 以上，且對方沒有護盾)
function resolveEating() {
  const flat = [];
  for (const a of actors.values()) for (const c of a.cells) flat.push({ c, a });

  for (let i = 0; i < flat.length; i++) {
    for (let j = i + 1; j < flat.length; j++) {
      const A = flat[i], B = flat[j];
      if (A.a === B.a || A.c.dead || B.c.dead) continue;
      const big = A.c.mass >= B.c.mass ? A : B;
      const small = big === A ? B : A;
      if (big.c.mass < small.c.mass * 1.15 || small.a.shield > 0) continue;
      const rb = radiusOf(big.c.mass);
      if (Math.abs(A.c.x - B.c.x) > rb || Math.abs(A.c.y - B.c.y) > rb) continue; // 快速排除
      const d = Math.hypot(A.c.x - B.c.x, A.c.y - B.c.y);
      if (d < rb - radiusOf(small.c.mass) * 0.3) {
        small.c.dead = true;
        dropDust(small.c.x, small.c.y, radiusOf(small.c.mass), small.a.hue, small.c.mass * 0.35);
        big.c.mass = Math.min(8000, big.c.mass + small.c.mass * 0.75);
        small.a.lastBy = { name: big.a.name, actor: big.a };
      }
    }
  }
}

function update(dt) {
  moveHoles(dt);
  for (const a of actors.values()) updateActor(a, dt);
  reapDead();
  resolveEating();
  reapDead();

  dust = dust.filter(d => !d.dead);
  while (dust.length < MAX_DUST) randomDust();
  rebuildGrid();
}

// ───────────── 傳送畫面給玩家 ─────────────
function broadcast() {
  sendCount++;
  const withLb = sendCount % 8 === 1;      // 排行榜每 8 次快照才更新一次
  const all = [...actors.values()];
  const info = new Map(all.map(a => [a, summarize(a)]));

  let ranked = null, lb = null;
  if (withLb) {
    ranked = all.slice().sort((a, b) => info.get(b).total - info.get(a).total);
    lb = ranked.slice(0, 8).map(a => ({ i: a.id, n: a.name, m: Math.round(info.get(a).total) }));
  }
  const holeData = holes.map(h => ({ x: Math.round(h.x), y: Math.round(h.y), r: HOLE_CORE }));

  for (const p of all) {
    const pi = info.get(p);
    const z = viewZoom(pi.total, pi.spread);
    const hw = VIEW_W / z + VIEW_PAD;
    const hh = VIEW_H / z + VIEW_PAD;

    const players = [];
    for (const a of all) {
      const big = info.get(a).big;
      for (const c of a.cells) {
        const r = radiusOf(c.mass);
        if (Math.abs(c.x - pi.cx) > hw + r || Math.abs(c.y - pi.cy) > hh + r) continue;
        players.push({
          i: c.id, o: a.id, n: a.name,
          x: Math.round(c.x), y: Math.round(c.y),
          m: Math.round(c.mass * 10) / 10,
          h: a.hue,
          s: a.shield > 0 ? 1 : 0,
          d: a.dashing ? 1 : 0,
          c: c === big ? a.chat : ''
        });
      }
    }

    const dd = [];
    forDustNear(pi.cx - hw, pi.cy - hh, pi.cx + hw, pi.cy + hh, d => {
      if (d.dead || Math.abs(d.x - pi.cx) > hw || Math.abs(d.y - pi.cy) > hh) return;
      dd.push([Math.round(d.x), Math.round(d.y), Math.round(d.v * 10) / 10, d.h]);
    });

    const msg = { p: players, d: dd, o: holeData, k: p.kills };
    if (withLb) {
      msg.lb = lb;
      msg.on = actors.size;
      msg.rk = ranked.indexOf(p) + 1;
      msg.tot = ranked.length;
    }
    p.sock.volatile.emit('s', msg);
  }
}

// ───────────── 連線處理 ─────────────
io.on('connection', socket => {
  socket.emit('online', actors.size);
  socket.data.name = null;
  socket.data.hue = 200;
  socket.data.lastChat = 0;

  socket.on('join', data => {
    if (!actors.has(socket.id) && actors.size >= MAX_PLAYERS) {
      socket.emit('full', { max: MAX_PLAYERS });
      return;
    }
    let name = data && typeof data.name === 'string' ? data.name : '';
    name = name.replace(/[\u0000-\u001f<>&"']/g, '').trim().slice(0, 14) || ('玩家' + Math.floor(100 + Math.random() * 900));
    actors.delete(socket.id);
    const a = createActor(socket.id, name, socket);
    socket.data.name = name;
    socket.data.hue = a.hue;
    socket.emit('joined', { id: socket.id, world: WORLD, holePull: HOLE_PULL });
    socket.emit('chatlog', chatHistory);
    emitOnline();
  });

  socket.on('input', data => {
    const a = actors.get(socket.id);
    if (!a || !data) return;
    if (typeof data.a === 'number' && isFinite(data.a)) a.ang = data.a;
    if (typeof data.s === 'number' && isFinite(data.s)) a.str = clamp(data.s, 0, 1);
    a.dashHeld = data.d === true || data.d === 1; // 按住 = true，放開 = false
  });

  socket.on('split', () => {
    const a = actors.get(socket.id);
    if (a) split(a);
  });

  // 聊天室：只要進過遊戲就能發言（死掉也能聊）
  socket.on('chat', text => {
    if (!socket.data.name || typeof text !== 'string') return;
    const now = Date.now();
    if (now - socket.data.lastChat < 800) return; // 防洗版
    text = text.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
    if (!text) return;
    socket.data.lastChat = now;
    const a = actors.get(socket.id);
    if (a) say(a, text, 5);
    const msg = { n: socket.data.name, t: text, h: socket.data.hue };
    chatHistory.push(msg);
    while (chatHistory.length > CHAT_HISTORY) chatHistory.shift();
    io.emit('chat', msg);
  });

  socket.on('disconnect', () => {
    if (actors.delete(socket.id)) emitOnline();
  });
});

// ───────────── 超新星事件 ─────────────
function scheduleNova(first) {
  const delay = first ? rand(20000, 40000) : rand(45000, 80000);
  setTimeout(() => {
    const x = rand(700, WORLD - 700);
    const y = rand(700, WORLD - 700);
    io.emit('event', { type: 'warn', x: Math.round(x), y: Math.round(y) });
    setTimeout(() => {
      for (let i = 0; i < 80; i++) {
        const ang = rand(0, Math.PI * 2);
        const d = rand(40, 340);
        addDust(x + Math.cos(ang) * d, y + Math.sin(ang) * d, 3, 48);
      }
      io.emit('event', { type: 'nova', x: Math.round(x), y: Math.round(y) });
    }, 4000);
    scheduleNova(false);
  }, delay);
}

// ───────────── 啟動 ─────────────
for (let i = 0; i < HOLE_COUNT; i++) {
  const ang = rand(0, Math.PI * 2);
  holes.push({ x: rand(600, WORLD - 600), y: rand(600, WORLD - 600), vx: Math.cos(ang) * 25, vy: Math.sin(ang) * 25 });
}
while (dust.length < MAX_DUST) randomDust();
rebuildGrid();
scheduleNova(true);

let lastT = Date.now();
let tickCount = 0;
setInterval(() => {
  const nowT = Date.now();
  const dt = Math.min(0.1, (nowT - lastT) / 1000);
  lastT = nowT;
  update(dt);
  if (++tickCount % SEND_EVERY === 0) broadcast();
}, 1000 / TICK_RATE);

server.listen(PORT, () => {
  console.log(`星塵競技場已啟動：http://localhost:${PORT}`);
});
