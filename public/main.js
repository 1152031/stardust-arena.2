/**
 * 星塵競技場 — 客戶端
 * 負責：畫面繪製 (Canvas)、讀取輸入並送給伺服器、顯示 HUD / 聊天 / 排行榜
 * 伺服器每秒傳來約 15 次快照，這裡用平滑插值讓畫面看起來是 60 FPS。
 */
(() => {
  'use strict';

  const socket = io();
  const $ = id => document.getElementById(id);
  const cv = $('game');
  const ctx = cv.getContext('2d');
  const mini = $('minimap');
  const mctx = mini.getContext('2d');

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const { radiusOf, viewZoom } = Shared; // 與伺服器共用的公式 (shared.js)

  // ───────────── 狀態 ─────────────
  let W = 0, H = 0, DPR = 1;
  let myId = null, joined = false, world = 7000, holePull = 380; // world / holePull 加入時由伺服器告知
  let hudOn = false;             // 是否在遊戲畫面（死掉後仍為 true，所以死了也能聊天）
  const ents = new Map();        // 畫面上的「細胞」（key = 細胞 id，e.o = 擁有者 id）
  let dust = [];
  let holes = [];
  const particles = [];
  const waves = [];              // 超新星衝擊波
  const warns = [];              // 超新星預警
  const cam = { x: 3500, y: 3500, s: 1, shake: 0 };
  const mouse = { x: 0, y: 0, has: false };
  const keys = new Set();
  let chatOpen = false;
  let muted = false;
  const hold = { shift: false, mouse: false, btn: false }; // 衝刺：按住才加速
  const isDashing = () => hold.shift || hold.mouse || hold.btn;
  function releaseHolds() { hold.shift = hold.mouse = hold.btn = false; }

  // ───────────── 畫布尺寸 ─────────────
  function resize() {
    DPR = Math.min(2, window.devicePixelRatio || 1);
    W = window.innerWidth;
    H = window.innerHeight;
    cv.width = Math.round(W * DPR);
    cv.height = Math.round(H * DPR);
  }
  window.addEventListener('resize', resize);
  resize();

  // ───────────── 聲音（簡單的 WebAudio 嗶聲）─────────────
  let actx = null;
  let lastBeep = 0;
  function initAudio() {
    if (actx) return;
    try { actx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { actx = null; }
  }
  function beep(freq, dur, vol, type) {
    if (muted || !actx) return;
    const o = actx.createOscillator();
    const g = actx.createGain();
    o.type = type || 'sine';
    o.frequency.value = freq;
    g.gain.setValueAtTime(vol || 0.04, actx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + dur);
    o.connect(g);
    g.connect(actx.destination);
    o.start();
    o.stop(actx.currentTime + dur);
  }

  // ───────────── 小工具：提示 / 公告 ─────────────
  function addFeed(text) {
    const feed = $('feed');
    const d = document.createElement('div');
    d.textContent = text;
    feed.appendChild(d);
    setTimeout(() => d.remove(), 6000);
    while (feed.children.length > 5) feed.firstChild.remove();
  }

  // 聊天室：訊息會保留 (最多 60 則)。聊天室關著時，舊訊息 12 秒後淡出；
  // 按 Enter 打開聊天室後，可以看到並捲動所有歷史訊息。
  function addChat(name, text, hue, fresh) {
    const log = $('chatlog');
    const d = document.createElement('div');
    d.className = 'msg' + (fresh === false ? ' old' : '');
    const b = document.createElement('b');
    b.style.color = `hsl(${hue}, 100%, 75%)`;
    b.textContent = name + '：';
    d.appendChild(b);
    d.appendChild(document.createTextNode(text));
    log.appendChild(d);
    if (fresh !== false) setTimeout(() => d.classList.add('old'), 12000);
    while (log.children.length > 60) log.firstChild.remove();
    log.scrollTop = log.scrollHeight;
  }

  let bannerTimer = 0;
  function banner(text, ms) {
    const el = $('banner');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => el.classList.remove('show'), ms || 2500);
  }

  function burst(x, y, hue, n, speed) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = (0.3 + Math.random()) * speed;
      particles.push({
        x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v,
        l: 0.6 + Math.random() * 0.6, ml: 1.2, h: hue, s: 2 + Math.random() * 3
      });
    }
  }

  // ───────────── 選單 / 加入遊戲 ─────────────
  const nameInput = $('nameInput');
  try { nameInput.value = localStorage.getItem('sa_name') || ''; } catch (e) { /* 忽略 */ }

  function startGame() {
    initAudio();
    const name = nameInput.value.trim();
    try { localStorage.setItem('sa_name', name); } catch (e) { /* 忽略 */ }
    socket.emit('join', { name });
  }
  $('playBtn').addEventListener('click', startGame);
  nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') startGame(); });
  $('againBtn').addEventListener('click', startGame);

  function showMenu() {
    hudOn = false;
    if (chatOpen) closeChat(false);
    releaseHolds();
    $('hud').classList.add('hidden');
    $('dead').classList.add('hidden');
    $('menu').classList.remove('hidden');
  }

  // ───────────── Socket 事件 ─────────────
  socket.on('connect', () => { myId = socket.id; });

  socket.on('disconnect', () => {
    joined = false;
    ents.clear();
    showMenu();
  });

  socket.on('online', n => { $('menuOnline').textContent = n; });

  socket.on('full', d => {
    $('menuMsg').textContent = `伺服器已滿（上限 ${d.max} 人），請稍後再試`;
  });

  socket.on('joined', d => {
    myId = d.id;
    world = d.world;
    holePull = d.holePull;
    joined = true;
    ents.clear();
    dust = [];
    particles.length = 0;
    releaseHolds();
    hudOn = true;
    $('menuMsg').textContent = '';
    $('menu').classList.add('hidden');
    $('dead').classList.add('hidden');
    $('hud').classList.remove('hidden');
    $('chatlog').innerHTML = '';
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  });

  // 加入時，伺服器會給最近的聊天紀錄
  socket.on('chatlog', list => {
    for (const m of list) addChat(m.n, m.t, m.h, false);
  });

  socket.on('s', s => {
    if (!joined) return;
    const seen = new Set();

    for (const p of s.p) {
      let e = ents.get(p.i);
      if (!e) {
        e = { id: p.i, o: p.o, x: p.x, y: p.y, m: p.m, tx: p.x, ty: p.y, tm: p.m, pulse: 0 };
        ents.set(p.i, e);
      }
      if (p.m > e.tm + 0.05) {
        e.pulse = 1;
        if (p.o === myId) {
          const now = performance.now();
          if (now - lastBeep > 70) {
            lastBeep = now;
            beep(520 + Math.min(500, (p.m - e.tm) * 60), 0.07, 0.035);
          }
        }
      }
      e.tx = p.x; e.ty = p.y; e.tm = p.m;
      e.n = p.n; e.h = p.h; e.s = p.s; e.d = p.d; e.c = p.c;
      seen.add(p.i);
    }

    // 消失的實體（被吞噬或離開視野）
    for (const [id, e] of ents) {
      if (seen.has(id)) continue;
      const onScreen = Math.abs(e.x - cam.x) < W / cam.s * 0.55 && Math.abs(e.y - cam.y) < H / cam.s * 0.55;
      // 同一個人的細胞合體時不放爆炸特效
      let merged = false;
      for (const o of ents.values()) {
        if (o !== e && o.o === e.o && seen.has(o.id) &&
            Math.hypot(o.x - e.x, o.y - e.y) < radiusOf(o.m) + radiusOf(e.m)) { merged = true; break; }
      }
      if (onScreen && !merged) burst(e.x, e.y, e.h, 26, 40 + radiusOf(e.m) * 3);
      ents.delete(id);
    }

    dust = s.d;
    holes = s.o;

    let myMass = 0, mine = 0;
    for (const e of ents.values()) if (e.o === myId) { myMass += e.tm; mine++; }
    if (mine) {
      $('statMass').textContent = Math.round(myMass);
      $('statKills').textContent = s.k;
    }

    if (s.lb) {
      const list = $('lbList');
      list.innerHTML = '';
      for (const row of s.lb) {
        const li = document.createElement('li');
        if (row.i === myId) li.className = 'me';
        const n = document.createElement('span');
        n.className = 'n';
        n.textContent = row.n;
        const m = document.createElement('span');
        m.className = 'm';
        m.textContent = row.m;
        li.appendChild(n);
        li.appendChild(m);
        list.appendChild(li);
      }
      $('statOnline').textContent = s.on;
      $('statRank').textContent = `${s.rk}/${s.tot}`;
    }
  });

  socket.on('dead', d => {
    joined = false;
    releaseHolds();
    for (const e of ents.values()) if (e.o === myId) burst(e.x, e.y, e.h, 60, 260);
    cam.shake = 18;
    beep(180, 0.5, 0.08, 'sawtooth');
    $('deadBy').textContent = `被 ${d.by} 吃掉了`;
    $('deadStats').textContent = `質量 ${d.mass}，吃掉 ${d.kills} 個`;
    setTimeout(() => {
      if (!joined) $('dead').classList.remove('hidden');
    }, 700);
  });

  socket.on('feed', d => addFeed(d.text));
  socket.on('chat', d => addChat(d.n, d.t, d.h));

  socket.on('event', d => {
    if (d.type === 'warn') {
      warns.push({ x: d.x, y: d.y, t0: performance.now(), until: performance.now() + 4000 });
      if (joined) banner('巨大能量球出現', 3000);
      beep(330, 0.25, 0.05, 'triangle');
    } else if (d.type === 'nova') {
      waves.push({ x: d.x, y: d.y, t0: performance.now() });
      burst(d.x, d.y, 48, 80, 700);
      const dd = Math.hypot(d.x - cam.x, d.y - cam.y);
      if (joined && dd < 1500) cam.shake = Math.max(cam.shake, 16 * (1 - dd / 1500));
      if (joined) banner('能量球爆炸(能獲得大量能量)', 2500);
      beep(880, 0.4, 0.05, 'triangle');
    }
  });

  // ───────────── 輸入 ─────────────
  window.addEventListener('pointermove', e => {
    mouse.x = e.clientX; mouse.y = e.clientY; mouse.has = true;
  });
  // 滑鼠左鍵：按住衝刺，放開停止
  cv.addEventListener('pointerdown', e => {
    mouse.x = e.clientX; mouse.y = e.clientY; mouse.has = true;
    if (e.pointerType === 'mouse' && e.button === 0 && joined) hold.mouse = true;
  });
  window.addEventListener('pointerup', e => { if (e.pointerType === 'mouse') hold.mouse = false; });
  window.addEventListener('pointercancel', () => { hold.mouse = false; });

  // 手機按鈕：衝刺是按住，分裂是點一下
  const dashBtn = $('dashBtn');
  dashBtn.addEventListener('pointerdown', e => {
    e.preventDefault();
    if (joined) hold.btn = true;
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) {
    dashBtn.addEventListener(ev, () => { hold.btn = false; });
  }
  $('splitBtn').addEventListener('pointerdown', e => {
    e.preventDefault();
    if (joined) socket.emit('split');
  });
  $('chatBtn').addEventListener('pointerdown', e => {
    e.preventDefault();
    if (chatOpen) closeChat(false); else openChat();
  });

  // ───────────── 聊天室 ─────────────
  const EMOTES = ['哈囉', '哈哈', '救命', '加油'];
  const chatBox = $('chat');
  const chatInput = $('chatInput');

  function openChat() {
    if (!hudOn) return;
    chatOpen = true;
    keys.clear();
    releaseHolds();
    chatBox.classList.add('open');
    chatInput.value = '';
    chatInput.focus();
    const log = $('chatlog');
    log.scrollTop = log.scrollHeight;
  }
  function closeChat(send) {
    const text = chatInput.value.trim();
    if (send && text) socket.emit('chat', text);
    chatOpen = false;
    chatInput.blur();
    chatBox.classList.remove('open');
  }
  chatInput.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return; // 注音 / 輸入法選字時的 Enter 不要送出
    if (e.key === 'Enter') closeChat(true);
    else if (e.key === 'Escape') closeChat(false);
    e.stopPropagation();
  });

  window.addEventListener('keydown', e => {
    if (document.activeElement === nameInput || chatOpen) return;
    if (e.code === 'Enter') { openChat(); e.preventDefault(); return; }
    if (e.code === 'Space') {
      if (joined && !e.repeat) socket.emit('split');   // 分裂
      e.preventDefault();
      return;
    }
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') { hold.shift = true; e.preventDefault(); return; } // 按住衝刺
    if (e.code === 'KeyM') { muted = !muted; banner(muted ? '已靜音' : '聲音開啟', 1200); return; }
    const idx = ['Digit1', 'Digit2', 'Digit3', 'Digit4'].indexOf(e.code);
    if (idx >= 0 && hudOn) { socket.emit('chat', EMOTES[idx]); return; }
    keys.add(e.code);
  });
  window.addEventListener('keyup', e => {
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') hold.shift = false;
    keys.delete(e.code);
  });
  window.addEventListener('blur', () => { keys.clear(); releaseHolds(); });

  function computeInput() {
    let dx = 0, dy = 0;
    if (keys.has('KeyW') || keys.has('ArrowUp')) dy -= 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) dy += 1;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) dx -= 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) dx += 1;
    if (dx || dy) return { a: Math.atan2(dy, dx), s: 1 };
    if (!mouse.has) return { a: 0, s: 0 };
    const mx = mouse.x - W / 2, my = mouse.y - H / 2;
    const d = Math.hypot(mx, my);
    const base = Math.min(W, H);
    return { a: Math.atan2(my, mx), s: clamp((d - base * 0.03) / (base * 0.18), 0, 1) };
  }
  setInterval(() => {
    if (!joined) return;
    const inp = computeInput();
    inp.d = isDashing();   // 衝刺狀態每次都一起送：按住 = true，放開 = false
    socket.volatile.emit('input', inp);
  }, 50);

  // ───────────── 繪圖 ─────────────
  function drawOrb(x, y, r, h, e, t, isMe) {
    ctx.fillStyle = `hsl(${h},60%,58%)`;
    ctx.beginPath(); ctx.arc(x, y, r, 0, 6.2832); ctx.fill();
    ctx.lineWidth = Math.max(2, r * 0.06);
    ctx.strokeStyle = isMe ? '#fff' : `hsl(${h},60%,36%)`;
    ctx.stroke();

    // 出生護盾
    if (e && e.s) {
      ctx.save();
      ctx.setLineDash([r * 0.35, r * 0.25]);
      ctx.lineDashOffset = -t * 40;
      ctx.lineWidth = Math.max(2, r * 0.06);
      ctx.strokeStyle = '#fff';
      ctx.beginPath(); ctx.arc(x, y, r * 1.2, 0, 6.2832); ctx.stroke();
      ctx.restore();
    }
  }

  function drawLabel(x, y, r, e) {
    const fs = clamp(r * 0.42, 11, 40);
    ctx.font = `700 ${fs}px system-ui, "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = fs * 0.2;
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.strokeText(e.n, x, y);
    ctx.fillStyle = '#fff';
    ctx.fillText(e.n, x, y);
    if (r > 34) {
      const f2 = fs * 0.62;
      ctx.font = `600 ${f2}px system-ui, sans-serif`;
      ctx.lineWidth = f2 * 0.2;
      ctx.strokeText(Math.round(e.m), x, y + fs * 0.95);
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      ctx.fillText(Math.round(e.m), x, y + fs * 0.95);
    }
  }

  function drawBubble(x, y, r, text) {
    const k = 1 / cam.s;
    ctx.save();
    ctx.translate(x, y - r - 20 * k);
    ctx.scale(k, k);
    ctx.font = '600 15px system-ui, "Noto Sans TC", sans-serif';
    const w = ctx.measureText(text).width + 22;
    const hgt = 28;
    ctx.fillStyle = 'rgba(255,255,255,0.94)';
    ctx.beginPath();
    ctx.roundRect(-w / 2, -hgt / 2, w, hgt, 10);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(-6, hgt / 2 - 1); ctx.lineTo(6, hgt / 2 - 1); ctx.lineTo(0, hgt / 2 + 8);
    ctx.fill();
    ctx.fillStyle = '#15171d';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 0, 1);
    ctx.restore();
  }

  function drawHole(h, t) {
    // 引力範圍（淡虛線）
    ctx.save();
    ctx.setLineDash([14, 18]);
    ctx.lineDashOffset = -t * 20;
    ctx.lineWidth = 2 / cam.s;
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.beginPath(); ctx.arc(h.x, h.y, holePull, 0, 6.2832); ctx.stroke();
    ctx.restore();

    // 核心：黑圓 + 一圈紫線（撞到就掉質量的範圍）
    ctx.fillStyle = '#000';
    ctx.lineWidth = h.r * 0.06;
    ctx.strokeStyle = '#8b6cff';
    ctx.beginPath(); ctx.arc(h.x, h.y, h.r * 0.82, 0, 6.2832); ctx.fill(); ctx.stroke();
  }

  function drawGrid() {
    const x0 = cam.x - W / 2 / cam.s, x1 = cam.x + W / 2 / cam.s;
    const y0 = cam.y - H / 2 / cam.s, y1 = cam.y + H / 2 / cam.s;
    const step = 200;
    ctx.lineWidth = 1 / cam.s;
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.beginPath();
    for (let x = Math.max(0, Math.floor(x0 / step) * step); x <= Math.min(world, x1); x += step) {
      ctx.moveTo(x, Math.max(0, y0)); ctx.lineTo(x, Math.min(world, y1));
    }
    for (let y = Math.max(0, Math.floor(y0 / step) * step); y <= Math.min(world, y1); y += step) {
      ctx.moveTo(Math.max(0, x0), y); ctx.lineTo(Math.min(world, x1), y);
    }
    ctx.stroke();
  }

  function drawBorder() {
    // 邊界外變暗 + 一條細線
    const pad = 5000;
    ctx.fillStyle = 'rgba(0,0,0,0.4)';
    ctx.beginPath();
    ctx.rect(-pad, -pad, world + pad * 2, world + pad * 2);
    ctx.rect(0, 0, world, world);
    ctx.fill('evenodd');
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'rgba(255,255,255,0.5)';
    ctx.strokeRect(0, 0, world, world);
  }

  function drawDust() {
    for (const d of dust) {
      ctx.fillStyle = `hsl(${d[3]},70%,65%)`;
      ctx.beginPath(); ctx.arc(d[0], d[1], 2.5 + Math.sqrt(d[2]) * 1.6, 0, 6.2832); ctx.fill();
    }
  }

  function drawEvents(now) {
    // 超新星預警：閃爍的金色圓圈
    for (let i = warns.length - 1; i >= 0; i--) {
      const w = warns[i];
      if (now > w.until) { warns.splice(i, 1); continue; }
      const p = (now - w.t0) / 4000;
      ctx.save();
      ctx.setLineDash([20, 16]);
      ctx.lineWidth = 4 / cam.s;
      ctx.strokeStyle = `rgba(255,211,107,${0.25 + 0.45 * Math.abs(Math.sin(p * 18))})`;
      ctx.beginPath(); ctx.arc(w.x, w.y, 360 * (1.1 - p * 0.2), 0, 6.2832); ctx.stroke();
      ctx.restore();
    }
    // 衝擊波
    for (let i = waves.length - 1; i >= 0; i--) {
      const w = waves[i];
      const age = (now - w.t0) / 1000;
      if (age > 1.4) { waves.splice(i, 1); continue; }
      ctx.lineWidth = 14 - age * 8;
      ctx.strokeStyle = `rgba(255,220,130,${1 - age / 1.4})`;
      ctx.beginPath(); ctx.arc(w.x, w.y, age * 650, 0, 6.2832); ctx.stroke();
    }
  }

  function drawParticles(dt) {
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.l -= dt;
      if (p.l <= 0) { particles.splice(i, 1); continue; }
      p.x += p.vx * dt; p.y += p.vy * dt;
      p.vx *= 0.96; p.vy *= 0.96;
      ctx.fillStyle = `hsla(${p.h},70%,65%,${clamp(p.l / p.ml, 0, 1)})`;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.s, 0, 6.2832); ctx.fill();
    }
  }

  function drawMinimap(now) {
    const S = mini.width;
    const k = S / world;
    mctx.fillStyle = '#1f222b';
    mctx.fillRect(0, 0, S, S);
    for (const h of holes) {
      mctx.fillStyle = '#8b6cff';
      mctx.beginPath(); mctx.arc(h.x * k, h.y * k, 4, 0, 6.2832); mctx.fill();
    }
    for (const w of warns) { // 超新星預警：閃爍的金圈
      if (Math.floor(now / 250) % 2) continue;
      mctx.strokeStyle = '#ffd36b';
      mctx.lineWidth = 2;
      mctx.beginPath(); mctx.arc(w.x * k, w.y * k, 9, 0, 6.2832); mctx.stroke();
    }
    mctx.strokeStyle = 'rgba(255,255,255,0.35)'; // 目前視野
    mctx.lineWidth = 1;
    mctx.strokeRect((cam.x - W / 2 / cam.s) * k, (cam.y - H / 2 / cam.s) * k, W / cam.s * k, H / cam.s * k);
    for (const e of ents.values()) {
      const isMe = e.o === myId;
      mctx.fillStyle = isMe ? '#fff' : `hsl(${e.h},60%,58%)`;
      mctx.beginPath();
      mctx.arc(e.x * k, e.y * k, isMe ? 4 : Math.max(2, radiusOf(e.m) * k * 1.2), 0, 6.2832);
      mctx.fill();
    }
  }

  // ───────────── 主迴圈 ─────────────
  let last = performance.now();
  function frame(nowMs) {
    const dt = Math.min(0.05, (nowMs - last) / 1000);
    last = nowMs;
    const t = nowMs / 1000;

    // 平滑插值
    const kPos = 1 - Math.exp(-dt * 14);
    const kMass = 1 - Math.exp(-dt * 8);
    for (const e of ents.values()) {
      e.x += (e.tx - e.x) * kPos;
      e.y += (e.ty - e.y) * kPos;
      e.m += (e.tm - e.m) * kMass;
      e.pulse = Math.max(0, e.pulse - dt * 4);
      if (e.d) burst(e.x, e.y, e.h, 1, 30); // 衝刺時留下尾跡
    }

    // 鏡頭
    const base = Math.max(W / 1920, H / 1080, 0.6);
    // 我的所有細胞：質量加權的中心、總質量、散開程度
    let mTot = 0, mx = 0, my = 0, mCount = 0;
    for (const e of ents.values()) {
      if (e.o !== myId) continue;
      mTot += e.m; mx += e.x * e.m; my += e.y * e.m; mCount++;
    }
    if (mCount) { mx /= mTot; my /= mTot; }
    let spread = 0;
    for (const e of ents.values()) {
      if (e.o === myId) spread = Math.max(spread, Math.hypot(e.x - mx, e.y - my));
    }
    if (mCount && joined) {
      cam.x += (mx - cam.x) * (1 - Math.exp(-dt * 10));
      cam.y += (my - cam.y) * (1 - Math.exp(-dt * 10));
      cam.s += (base * viewZoom(mTot, spread) - cam.s) * (1 - Math.exp(-dt * 4));
    } else if (!joined && mCount) {
      // 死亡後鏡頭停在原地
    } else {
      cam.x = world / 2 + Math.cos(t * 0.05) * 800;
      cam.y = world / 2 + Math.sin(t * 0.05) * 800;
      cam.s += (base * 1.0 - cam.s) * (1 - Math.exp(-dt * 4));
    }
    cam.shake *= Math.exp(-dt * 6);

    // 背景
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.fillStyle = '#15171d';
    ctx.fillRect(0, 0, W, H);

    // 世界
    ctx.save();
    const shx = (Math.random() - 0.5) * cam.shake;
    const shy = (Math.random() - 0.5) * cam.shake;
    ctx.translate(W / 2 + shx, H / 2 + shy);
    ctx.scale(cam.s, cam.s);
    ctx.translate(-cam.x, -cam.y);

    drawGrid();
    drawBorder();
    for (const h of holes) drawHole(h, t);
    drawDust();
    drawEvents(nowMs);

    const list = Array.from(ents.values()).sort((a, b) => a.m - b.m);
    for (const e of list) {
      const r = radiusOf(e.m) * (1 + 0.07 * e.pulse);
      drawOrb(e.x, e.y, r, e.h, e, t, e.o === myId);
      drawLabel(e.x, e.y, r, e);
    }
    for (const e of list) {
      if (e.c) drawBubble(e.x, e.y, radiusOf(e.m), e.c);
    }
    drawParticles(dt);
    ctx.restore();

    if (joined || ents.size) drawMinimap(nowMs);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
