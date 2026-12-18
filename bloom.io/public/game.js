/* bloom.io client - canvas renderer, input, HUD and multiplayer presentation. */
(function () {
  'use strict';

  const B = window.BLOOM;
  if (!B) throw new Error('Shared bloom constants failed to load.');

  const $ = id => document.getElementById(id);
  const canvas = $('game-canvas');
  const ctx = canvas.getContext('2d');
  const minimap = $('minimap');
  const minimapCtx = minimap.getContext('2d');
  // Same-origin when served by the game server; when the exported index.html is
  // opened straight from disk (file://), talk to the local game server instead.
  const socket = window.location.protocol === 'file:'
    ? io('http://localhost:3000')
    : io();
  const TAU = Math.PI * 2;
  const DPR = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  const worldStatics = B.generateWorldStatics(B.STATIC_WORLD_SEED);

  const state = {
    connected: false,
    disconnected: false,
    joined: false,
    welcomed: false,
    playerId: null,
    identity: { name: '', color: '#f4a6c1' },
    self: null,
    selfRender: null,
    lastSelfHp: null,
    hurtFlash: 0,
    inventory: { active: Array(10).fill(null), reserve: Array(100).fill(null), selected: 0, unlocked: 3, craftLuck: 0 },
    inventoryOpen: false,
    selectedInvUid: null,
    invFilters: { query: '', rarity: -1, category: 'all', sort: 'rarityDesc', grouped: true },
    craftFilters: { query: '', rarity: -1, grouped: true },
    authMode: 'guest',
    accountName: null,
    invView: 'backpack',
    dexSelectedId: null,
    squad: null,
    squadmates: [],
    nearbySquads: [],
    nearbyBots: [],
    portals: B.PORTALS || [],
    bosses: [],
    leaderboard: [],
    settings: { mouseFollow: false, sound: true },
    keys: new Set(),
    mouse: { x: window.innerWidth / 2, y: window.innerHeight / 2, worldX: B.WORLD.SPAWN_X, worldY: B.WORLD.SPAWN_Y, left: false, right: false },
    camera: { x: B.WORLD.CENTER, y: B.WORLD.CENTER, zoom: 1 },
    view: { width: window.innerWidth, height: window.innerHeight },
    chat: { channel: 'local', messages: [] },
    hoverSlot: null,
    craft: { open: false, selected: [] },
    squadOpen: false,
    boss: null,
    announcementTimer: 0,
    lastSnapshotAt: 0,
    lastInputAt: 0,
    deathVisible: false,
    respawnIn: 0,
    particles: [],
    texts: [],
    minimapCache: null
  };

  // -------------------------------------------------------------------------
  // Small utilities
  // -------------------------------------------------------------------------
  function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function lerpAngle(a, b, t) {
    let d = ((b - a + Math.PI) % TAU + TAU) % TAU - Math.PI;
    return a + d * t;
  }
  function expLerp(current, target, rate, dt) { return current + (target - current) * (1 - Math.exp(-rate * dt)); }
  function dist2(ax, ay, bx, by) { const dx = ax - bx; const dy = ay - by; return dx * dx + dy * dy; }
  function hash2(x, y, seed) {
    let n = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1442695041);
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  }
  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  function roundedRect(context, x, y, w, h, r) {
    const radius = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
    context.beginPath();
    context.moveTo(x + radius, y);
    context.arcTo(x + w, y, x + w, y + h, radius);
    context.arcTo(x + w, y + h, x, y + h, radius);
    context.arcTo(x, y + h, x, y, radius);
    context.arcTo(x, y, x + w, y, radius);
    context.closePath();
  }
  function polygon(context, points) {
    context.beginPath();
    points.forEach((point, index) => index ? context.lineTo(point[0], point[1]) : context.moveTo(point[0], point[1]));
    context.closePath();
  }
  function rarityColor(index) { return B.getRarity(index).color; }

  // -------------------------------------------------------------------------
  // Web Audio synthesis
  // -------------------------------------------------------------------------
  class SoundEngine {
    constructor() { this.ctx = null; this.enabled = true; this.lastPlayed = {}; this.master = null; }
    init() {
      if (this.ctx) {
        if (this.ctx.state === 'suspended') this.ctx.resume();
        return;
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.24;
      this.master.connect(this.ctx.destination);
    }
    setEnabled(value) { this.enabled = value; if (this.master) this.master.gain.value = value ? 0.24 : 0; }
    throttle(key, ms) {
      const now = performance.now();
      if (this.lastPlayed[key] && now - this.lastPlayed[key] < ms) return false;
      this.lastPlayed[key] = now;
      return true;
    }
    tone(freq, duration, options = {}) {
      if (!this.enabled || !this.ctx) return;
      const type = options.type || 'sine';
      const gainValue = options.gain === undefined ? 0.15 : options.gain;
      const attack = options.attack || 0.005;
      const when = this.ctx.currentTime + (options.delay || 0);
      const oscillator = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      oscillator.type = type;
      oscillator.frequency.setValueAtTime(freq, when);
      if (options.slide) oscillator.frequency.exponentialRampToValueAtTime(Math.max(20, freq * options.slide), when + duration);
      gain.gain.setValueAtTime(0.0001, when);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, gainValue), when + attack);
      gain.gain.exponentialRampToValueAtTime(0.0001, when + duration);
      oscillator.connect(gain);
      gain.connect(this.master);
      oscillator.start(when);
      oscillator.stop(when + duration + 0.02);
    }
    noise(duration, gainValue = 0.12, filterFreq = 1200) {
      if (!this.enabled || !this.ctx) return;
      const length = Math.max(1, Math.floor(this.ctx.sampleRate * duration));
      const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length);
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      const filter = this.ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = filterFreq;
      const gain = this.ctx.createGain();
      gain.gain.value = gainValue;
      source.connect(filter); filter.connect(gain); gain.connect(this.master);
      source.start();
    }
    hit() { if (!this.throttle('hit', 45)) return; this.tone(130, 0.07, { type: 'square', gain: 0.06, slide: 0.7 }); this.noise(0.04, 0.035, 900); }
    shoot() { if (!this.throttle('shoot', 70)) return; this.tone(440, 0.08, { type: 'triangle', gain: 0.05, slide: 0.55 }); }
    pickup() { if (!this.throttle('pickup', 55)) return; this.tone(660, 0.07, { type: 'sine', gain: 0.06 }); this.tone(990, 0.09, { type: 'sine', gain: 0.045, delay: 0.045 }); }
    heal() { if (!this.throttle('heal', 130)) return; this.tone(523, 0.1, { type: 'sine', gain: 0.04 }); this.tone(784, 0.13, { type: 'sine', gain: 0.035, delay: 0.06 }); }
    shatter() { if (!this.throttle('shatter', 80)) return; this.noise(0.14, 0.09, 2600); this.tone(220, 0.1, { type: 'triangle', gain: 0.04, slide: 0.55 }); }
    levelUp() {
      this.tone(523, 0.14, { type: 'triangle', gain: 0.08 });
      this.tone(659, 0.16, { type: 'triangle', gain: 0.07, delay: 0.09 });
      this.tone(784, 0.22, { type: 'triangle', gain: 0.07, delay: 0.18 });
      this.tone(1046, 0.28, { type: 'sine', gain: 0.06, delay: 0.28 });
    }
    death() { this.tone(220, 0.5, { type: 'sawtooth', gain: 0.07, slide: 0.35 }); this.noise(0.5, 0.08, 700); }
    craft(success) {
      if (success) {
        [523, 659, 784, 1046].forEach((f, i) => this.tone(f, 0.2, { type: 'triangle', gain: 0.06, delay: i * 0.07 }));
      } else {
        this.tone(220, 0.18, { type: 'square', gain: 0.04, slide: 0.75 });
        this.noise(0.2, 0.04, 600);
      }
    }
    chat() { if (!this.throttle('chat', 120)) return; this.tone(780, 0.05, { type: 'sine', gain: 0.03 }); }
    boss() {
      this.tone(73, 0.55, { type: 'sawtooth', gain: 0.055, slide: 0.8 });
      this.tone(110, 0.45, { type: 'triangle', gain: 0.04, delay: 0.16 });
    }
    dash() { this.noise(0.12, 0.055, 1800); this.tone(300, 0.12, { type: 'sine', gain: 0.035, slide: 1.6 }); }
  }
  const sound = new SoundEngine();
  sound.enabled = state.settings.sound;

  // -------------------------------------------------------------------------
  // Entity interpolation
  // -------------------------------------------------------------------------
  class EntityInterpolator {
    constructor(ttl) { this.ttl = ttl; this.entities = new Map(); }
    ingest(list, now) {
      const seen = new Set();
      for (const data of list || []) {
        seen.add(data.id);
        let entry = this.entities.get(data.id);
        if (!entry) {
          entry = { samples: [], lastSeen: now };
          this.entities.set(data.id, entry);
        }
        entry.samples.push({ time: now, data });
        if (entry.samples.length > 10) entry.samples.shift();
        entry.lastSeen = now;
      }
      for (const [id, entry] of this.entities) if (now - entry.lastSeen > this.ttl) this.entities.delete(id);
    }
    sample(entry, now) {
      if (!entry.samples.length) return null;
      const target = now - B.VIEW.INTERPOLATION_DELAY;
      if (target <= entry.samples[0].time) return entry.samples[0].data;
      if (target >= entry.samples[entry.samples.length - 1].time) return entry.samples[entry.samples.length - 1].data;
      for (let i = 0; i < entry.samples.length - 1; i++) {
        const a = entry.samples[i];
        const b = entry.samples[i + 1];
        if (target >= a.time && target <= b.time) {
          const t = (target - a.time) / Math.max(0.0001, b.time - a.time);
          return interpolateEntity(a.data, b.data, t);
        }
      }
      return entry.samples[entry.samples.length - 1].data;
    }
    all(now) {
      const result = [];
      for (const entry of this.entities.values()) {
        const data = this.sample(entry, now);
        if (data) result.push(data);
      }
      return result;
    }
    latest(now) {
      const result = [];
      for (const entry of this.entities.values()) if (entry.samples.length) result.push(entry.samples[entry.samples.length - 1].data);
      return result;
    }
  }

  const ANGLE_KEYS = new Set(['angle', 'aimAngle', 'facing']);
  function interpolateValue(key, a, b, t) {
    if (typeof a === 'number' && typeof b === 'number') return ANGLE_KEYS.has(key) ? lerpAngle(a, b, t) : lerp(a, b, t);
    if (Array.isArray(a) && Array.isArray(b)) {
      const out = [];
      const length = Math.max(a.length, b.length);
      for (let i = 0; i < length; i++) {
        const bv = b[i] === undefined ? a[i] : b[i];
        let av = a[i] === undefined ? b[i] : a[i];
        if (bv && bv.uid) av = a.find(item => item && item.uid === bv.uid) || bv;
        out.push(interpolateEntity(av, bv, t));
      }
      return out;
    }
    if (a && b && typeof a === 'object' && typeof b === 'object') return interpolateEntity(a, b, t);
    return b;
  }
  function interpolateEntity(a, b, t) {
    if (!a) return b;
    if (!b) return a;
    if (typeof a !== 'object' || typeof b !== 'object') return t < 0.5 ? a : b;
    if (Array.isArray(a) || Array.isArray(b)) return interpolateValue('', a, b, t);
    const out = {};
    const keys = new Set(Object.keys(a).concat(Object.keys(b)));
    for (const key of keys) {
      const av = a[key];
      const bv = b[key];
      if (typeof av === 'number' || typeof bv === 'number' || Array.isArray(av) || Array.isArray(bv)) out[key] = interpolateValue(key, av, bv, t);
      else out[key] = bv === undefined ? av : bv;
    }
    return out;
  }

  const interpolators = {
    players: new EntityInterpolator(650),
    mobs: new EntityInterpolator(650),
    projectiles: new EntityInterpolator(360),
    pickups: new EntityInterpolator(900),
    summons: new EntityInterpolator(650),
    effects: new EntityInterpolator(500)
  };

  // -------------------------------------------------------------------------
  // Networking
  // -------------------------------------------------------------------------
  function emitJoin() {
    if (!state.connected) return;
    socket.emit('join', { name: state.identity.name, color: state.identity.color });
  }

  function storedAuth() {
    try {
      const raw = localStorage.getItem('bloom_auth');
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.name && parsed.token ? parsed : null;
    } catch (_) { return null; }
  }

  function emitTokenLogin() {
    const auth = storedAuth();
    if (!auth || !state.connected) return false;
    socket.emit('tokenLogin', { name: auth.name, token: auth.token });
    return true;
  }

  socket.on('authOk', data => {
    try { localStorage.setItem('bloom_auth', JSON.stringify({ name: data.name, token: data.token })); } catch (_) {}
    state.accountName = data.name;
    refreshSavedLogin();
  });

  socket.on('authError', data => {
    const label = $('connection-label');
    label.textContent = data.message || 'Login failed.';
    label.classList.add('error');
    if (/expired/i.test(data.message || '')) {
      try { localStorage.removeItem('bloom_auth'); } catch (_) {}
      refreshSavedLogin();
    }
  });

  socket.on('connect', () => {
    state.connected = true;
    $('connection-label').textContent = 'Connected. Ready to bloom.';
    $('connection-label').classList.remove('error');
    if (state.disconnected && state.welcomed) {
      if (!emitTokenLogin()) emitJoin();
      state.disconnected = false;
    }
    socket.emit('viewport', { w: window.innerWidth, h: window.innerHeight });
  });

  socket.on('disconnect', () => {
    state.connected = false;
    state.disconnected = true;
    $('connection-label').textContent = 'Connection lost. Reconnecting...';
    $('connection-label').classList.add('error');
    if (state.joined) toast('Connection lost. Reconnecting...', '#ff8585');
  });

  socket.on('welcome', data => {
    state.joined = true;
    state.welcomed = true;
    state.playerId = data.id;
    state.accountName = data.account || null;
    $('title-screen').classList.add('hidden');
    $('game-shell').classList.remove('hidden');
    state.camera.x = B.WORLD.SPAWN_X;
    state.camera.y = B.WORLD.SPAWN_Y;
    $('hud-name').textContent = data.name;
    document.title = data.name + ' - bloom.io';
    resize();
    socket.emit('viewport', { w: window.innerWidth, h: window.innerHeight });
  });

  socket.on('snapshot', snapshot => {
    const now = performance.now();
    state.lastSnapshotAt = now;
    state.self = snapshot.self;
    state.squadmates = snapshot.squadmates || [];
    state.portals = snapshot.portals || state.portals;
    state.nearbySquads = snapshot.nearbySquads || [];
    state.nearbyBots = snapshot.nearbyBots || [];
    interpolators.players.ingest(snapshot.players, now);
    interpolators.mobs.ingest(snapshot.mobs, now);
    interpolators.projectiles.ingest(snapshot.projectiles, now);
    interpolators.pickups.ingest(snapshot.pickups, now);
    interpolators.summons.ingest(snapshot.summons, now);
    interpolators.effects.ingest(snapshot.effects, now);
    processEvents(snapshot.events || []);
    updateDeathOverlay();
    updateHud();
    updateBossBar(now);
    if (state.craft.open) updateCraftLive();
    if (state.hoverSlot) refreshTooltip();
  });

  socket.on('inventory', inventory => {
    state.inventory = inventory;
    const stillValid = state.craft.selected.filter(uid => findInventoryPetal(uid));
    if (stillValid.length !== state.craft.selected.length) state.craft.selected = stillValid;
    renderHotbar();
    if (state.craft.open) renderCraft();
    if (state.inventoryOpen) renderInventory();
  });

  socket.on('squadUpdate', squad => {
    state.squad = squad;
    if (state.squadOpen) renderSquad();
  });

  socket.on('bosses', bosses => { state.bosses = bosses || []; });

  socket.on('leaderboard', list => {
    state.leaderboard = list || [];
    renderLeaderboard();
  });

  socket.on('chat', message => appendChat(message));

  socket.on('announcement', data => {
    showAnnouncement(data.text, data.color);
    if (/spawned/i.test(data.text)) sound.boss();
  });

  socket.on('toast', data => toast(data.text, data.color));

  socket.on('levelUp', data => {
    toast('Level ' + data.level + '! ' + data.unlocked + ' active slots unlocked.', '#ffe65d');
    sound.levelUp();
  });

  socket.on('death', data => {
    state.deathVisible = true;
    state.respawnIn = data.respawnIn || B.PLAYER.RESPAWN_TIME;
    $('death-overlay').classList.remove('hidden');
    sound.death();
  });

  socket.on('respawned', () => {
    state.deathVisible = false;
    $('death-overlay').classList.add('hidden');
  });

  socket.on('craftResult', result => {
    const resultEl = $('craft-result');
    const megaButton = $('mega-craft-submit');
    if (megaButton) megaButton.disabled = false;
    if (result.bulk) {
      sound.craft(result.successes > 0);
      resultEl.style.color = result.successes ? '#2f7a34' : '#9c3b3b';
      resultEl.textContent = result.attempts
        ? 'MEGA CRAFT: ' + result.attempts + ' attempt' + (result.attempts === 1 ? '' : 's') + ' · ' +
          result.successes + ' crafted · ' + result.destroyed + ' lost · Luck +' + Math.round(result.luck * 100) + '%'
        : 'No complete ×5 sets to mega-craft yet.';
      state.craft.selected = [];
      renderCraft();
      return;
    }
    sound.craft(result.success);
    if (result.success) {
      resultEl.style.color = rarityColor(result.rarity);
      resultEl.textContent = 'SUCCESS! ' + B.getRarity(result.rarity).name + ' ' + B.PETAL_BY_ID[result.petalId].name + ' crafted.';
    } else {
      resultEl.style.color = '#9c3b3b';
      resultEl.textContent = 'Fusion failed. ' + result.destroyed + ' petal' + (result.destroyed === 1 ? '' : 's') + ' lost. Luck +' + Math.round(result.luck * 100) + '%.';
    }
    state.craft.selected = [];
    renderCraft();
  });

  // -------------------------------------------------------------------------
  // Events -> particles and floating text
  // -------------------------------------------------------------------------
  function processEvents(events) {
    for (const event of events) {
      const color = event.color || '#ffe65d';
      if (event.type === 'damage') {
        spawnText(event.x, event.y, '-' + Math.max(1, Math.round(event.amount)), color);
        spawnParticles(event.x, event.y, color, 3, 48, 0.35, 2);
        sound.hit();
      } else if (event.type === 'heal') {
        spawnText(event.x, event.y, '+' + Math.max(1, Math.round(event.amount)), '#7eef6d');
        spawnParticles(event.x, event.y, '#7eef6d', 4, 35, 0.6, 2.5);
        sound.heal();
      } else if (event.type === 'xp') {
        spawnText(event.x, event.y, event.text || ('+' + event.amount + ' XP'), '#8ee8ff');
        sound.pickup();
      } else if (event.type === 'shatter') {
        spawnParticles(event.x, event.y, color, 11, 110, 0.7, 3);
        spawnText(event.x, event.y - 12, event.text || 'SHATTER', color);
        sound.shatter();
      } else if (event.type === 'level') {
        spawnParticles(event.x, event.y, '#ffe65d', 22, 150, 1.1, 3.5);
        spawnText(event.x, event.y - 25, event.text || 'LEVEL UP', '#ffe65d');
      } else if (event.type === 'death') {
        spawnParticles(event.x, event.y, '#ffd7d7', 18, 120, 0.9, 3);
        if (event.text) spawnText(event.x, event.y - 18, event.text, '#ffb2b2');
      } else if (event.type === 'block') {
        spawnText(event.x, event.y, event.text || 'BLOCK', '#c7f4ff');
        spawnParticles(event.x, event.y, '#c7f4ff', 4, 55, 0.3, 2);
      } else if (event.type === 'chain') {
        spawnParticles(event.x, event.y, '#fff58a', 6, 80, 0.35, 2);
      } else if (event.type === 'burn') {
        if (Math.random() < 0.25) spawnParticles(event.x, event.y, '#ff8a36', 1, 25, 0.5, 2);
      } else if (event.type === 'explosion') {
        spawnParticles(event.x, event.y, color, 20, 160, 0.7, 4);
        spawnText(event.x, event.y, event.text || 'BOOM', color);
        sound.shatter();
      } else if (event.type === 'summon') {
        spawnParticles(event.x, event.y, color, 10, 80, 0.6, 3);
        spawnText(event.x, event.y - 16, event.text || 'SUMMON', color);
      } else if (event.type === 'dash') {
        spawnParticles(event.x, event.y, color, 8, 80, 0.4, 2);
        sound.dash();
      } else if (event.type === 'knockback' || event.type === 'clash' || event.type === 'pop') {
        spawnParticles(event.x, event.y, color, 3, 45, 0.35, 2);
      } else if (event.type === 'portal') {
        spawnParticles(event.x, event.y, color, 14, 130, 0.7, 3);
        spawnText(event.x, event.y - 20, event.text || 'PORTAL', color);
      } else if (event.type === 'ambush') {
        spawnText(event.x, event.y, event.text || 'AMBUSH', '#8fd477');
        spawnParticles(event.x, event.y, '#8fd477', 9, 90, 0.55, 3);
      }
    }
  }

  function spawnText(x, y, text, color) {
    state.texts.push({ x, y, text, color, life: 0.9, maxLife: 0.9, vy: -36, vx: (Math.random() - 0.5) * 12 });
    if (state.texts.length > 90) state.texts.splice(0, state.texts.length - 90);
  }

  function spawnParticles(x, y, color, count, speed, life, size) {
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * TAU;
      const velocity = speed * (0.35 + Math.random() * 0.8);
      state.particles.push({
        x, y, vx: Math.cos(angle) * velocity, vy: Math.sin(angle) * velocity,
        life: life * (0.6 + Math.random() * 0.7), maxLife: life,
        size: size * (0.5 + Math.random()), color, gravity: 25
      });
    }
    if (state.particles.length > 500) state.particles.splice(0, state.particles.length - 500);
  }

  // -------------------------------------------------------------------------
  // HUD, hotbar and tooltip
  // -------------------------------------------------------------------------
  const slotRefs = { active: [], reserve: [] };

  function buildHotbar() {
    for (const row of ['active', 'reserve']) {
      const container = row === 'active' ? $('active-row') : $('reserve-row');
      for (let i = 0; i < 10; i++) {
        const button = document.createElement('button');
        button.className = 'petal-slot empty';
        button.dataset.row = row;
        button.dataset.index = String(i);
        button.innerHTML = '<canvas width="88" height="88"></canvas><span class="slot-key">' + ((i + 1) % 10) + '</span><div class="slot-durability"><i></i></div><div class="slot-lock">×</div><div class="slot-cooldown"></div>';
        button.addEventListener('mouseenter', () => {
          state.hoverSlot = { row, index: i };
          refreshTooltip();
        });
        button.addEventListener('mouseleave', () => {
          state.hoverSlot = null;
          $('tooltip').classList.add('hidden');
        });
        button.addEventListener('click', () => {
          if (row === 'active' && i < state.inventory.unlocked) socket.emit('selectSlot', i);
        });
        button.addEventListener('contextmenu', event => {
          event.preventDefault();
          if (row === 'active' && i < state.inventory.unlocked) socket.emit('swapSlot', i);
        });
        container.appendChild(button);
        slotRefs[row].push(button);
      }
    }
  }

  function findInventoryPetal(uid) {
    for (const row of ['active', 'reserve']) {
      for (let i = 0; i < state.inventory[row].length; i++) {
        const petal = state.inventory[row][i];
        if (petal && petal.uid === uid) return { petal, row, index: i };
      }
    }
    return null;
  }

  function findPetalView(uid) {
    if (!state.self || !state.self.petals) return null;
    return state.self.petals.find(p => p.uid === uid) || null;
  }

  function petalIconCanvas(petalId, rarityIndex, cssSize) {
    const icon = document.createElement('canvas');
    icon.width = 64;
    icon.height = 64;
    if (cssSize) { icon.style.width = cssSize + 'px'; icon.style.height = cssSize + 'px'; }
    const context = icon.getContext('2d');
    context.imageSmoothingEnabled = false;
    context.drawImage(petalSprite(petalId, rarityIndex, 1), 0, 0, 64, 64);
    return icon;
  }

  function renderHotbar() {
    for (const row of ['active', 'reserve']) {
      for (let i = 0; i < 10; i++) {
        const button = slotRefs[row][i];
        const petal = state.inventory[row][i];
        const locked = row === 'active' && i >= state.inventory.unlocked;
        button.dataset.petalId = petal ? petal.petalId : '';
        button.dataset.rarity = petal ? String(petal.rarity) : '';
        button.title = petal ? B.getRarity(petal.rarity).name + ' ' + B.PETAL_BY_ID[petal.petalId].name : locked ? 'Locked slot' : 'Empty slot';
        button.classList.toggle('locked', locked);
        button.classList.toggle('empty', !petal && !locked);
        button.classList.toggle('selected', row === 'active' && i === state.inventory.selected && !!petal);
        button.querySelector('.slot-lock').style.display = locked ? 'grid' : 'none';
        const iconCanvas = button.querySelector('canvas');
        const iconCtx = iconCanvas.getContext('2d');
        iconCtx.clearRect(0, 0, iconCanvas.width, iconCanvas.height);
        const durability = button.querySelector('.slot-durability');
        const cooldown = button.querySelector('.slot-cooldown');
        if (!petal) {
          durability.style.display = 'none';
          cooldown.style.display = 'none';
          button.style.setProperty('--rarity', '#7eef6d');
          continue;
        }
        button.style.setProperty('--rarity', rarityColor(petal.rarity));
        iconCtx.imageSmoothingEnabled = false;
        iconCtx.drawImage(petalSprite(petal.petalId, petal.rarity, 1), 4, 4, 80, 80);
        const view = findPetalView(petal.uid);
        const hp = view ? view.hp : petal.hp;
        const maxHp = view ? view.maxHp : petal.maxHp;
        durability.style.display = 'block';
        const fill = durability.querySelector('i');
        const ratio = maxHp > 0 ? clamp(hp / maxHp, 0, 1) : 0;
        fill.style.width = (ratio * 100) + '%';
        fill.style.background = ratio > 0.55 ? '#7eef6d' : ratio > 0.25 ? '#ffe65d' : '#ff5c5c';
        if (view && view.broken && view.reloadRemaining > 0) {
          cooldown.style.display = 'grid';
          cooldown.textContent = Math.ceil(view.reloadRemaining) + 's';
        } else {
          cooldown.style.display = 'none';
        }
      }
    }
    $('active-slot-count').textContent = state.inventory.active.filter(Boolean).length + ' / 10';
  }

  function refreshTooltip() {
    if (!state.hoverSlot) return;
    const { row, index } = state.hoverSlot;
    const petal = state.inventory[row][index];
    const tooltip = $('tooltip');
    if (!petal) { tooltip.classList.add('hidden'); return; }
    const data = B.getPetalStats(petal.petalId, petal.rarity);
    if (!data) { tooltip.classList.add('hidden'); return; }
    const rarity = B.getRarity(petal.rarity);
    const view = findPetalView(petal.uid);
    const currentHp = view ? view.hp : petal.hp;
    const maxHp = view ? view.maxHp : petal.maxHp;
    const stats = [];
    for (const [key, value] of Object.entries(data.stats)) {
      if (key === 'durability' || key === 'reload') continue;
      stats.push([key, value]);
    }
    const statHtml = stats.slice(0, 10).map(([key, value]) => {
      const label = key.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase());
      return '<div><span>' + escapeHtml(label) + '</span><strong>' + formatStatValue(key, value) + '</strong></div>';
    }).join('');
    tooltip.innerHTML =
      '<h3>' + escapeHtml(data.name) + '</h3>' +
      '<div class="tip-rarity" style="color:' + rarity.color + '">' + rarity.name + ' · ' + escapeHtml(data.category) + '</div>' +
      '<span class="tip-category">' + (row === 'active' ? 'ACTIVE' : 'RESERVE') + '</span>' +
      '<p>' + escapeHtml(data.description) + '</p>' +
      '<div class="tip-stats">' +
        '<div><span>Durability</span><strong>' + Math.max(0, Math.round(currentHp)) + ' / ' + Math.round(maxHp) + '</strong></div>' +
        '<div><span>Reload</span><strong>' + data.stats.reload.toFixed(2) + 's</strong></div>' +
        statHtml +
      '</div>' +
      (view && view.broken ? '<div class="tip-extra">Broken · reloading for ' + Math.ceil(view.reloadRemaining) + 's</div>' : '');
    tooltip.classList.remove('hidden');
    const width = tooltip.offsetWidth || 245;
    const height = tooltip.offsetHeight || 200;
    let x = state.mouse.x + 16;
    let y = state.mouse.y + 16;
    if (x + width > window.innerWidth - 8) x = state.mouse.x - width - 12;
    if (y + height > window.innerHeight - 8) y = window.innerHeight - height - 8;
    tooltip.style.left = Math.max(8, x) + 'px';
    tooltip.style.top = Math.max(8, y) + 'px';
  }

  function formatStatValue(key, value) {
    if (typeof value !== 'number') return String(value);
    const rounded = Math.abs(value) >= 10 ? Math.round(value) : Math.round(value * 100) / 100;
    if (['slow', 'critBonus', 'armorPierce', 'lifesteal', 'regenReduction', 'healingMultiplier', 'damageAbsorb', 'reflect', 'chill', 'moveSpeedPenalty', 'trapSlow', 'damageReduction', 'regenThreshold', 'armor'].includes(key)) return Math.round(value * 100) + '%';
    if (['reload', 'absorbDelay', 'slowDuration', 'cloudLife', 'trapLife', 'pulseInterval', 'shredDuration', 'burnDuration', 'poisonDuration', 'chillDuration', 'gravityDuration', 'shieldRecharge', 'releaseTime', 'projectileLife', 'beamInterval', 'hitInterval'].includes(key)) return rounded + 's';
    return String(rounded);
  }

  function updateHud() {
    const self = state.self;
    if (!self) return;
    const hpRatio = self.maxHp > 0 ? clamp(self.hp / self.maxHp, 0, 1) : 0;
    const shieldRatio = self.maxHp > 0 ? clamp(self.shield / self.maxHp, 0, 1) : 0;
    const xpRatio = self.xpNext > 0 ? clamp(self.xp / self.xpNext, 0, 1) : 0;
    $('health-fill').style.width = (hpRatio * 100) + '%';
    $('shield-fill').style.width = (shieldRatio * 100) + '%';
    $('xp-fill').style.width = (xpRatio * 100) + '%';
    $('health-label').textContent = Math.ceil(self.hp) + ' / ' + Math.ceil(self.maxHp) + (self.shield > 0 ? ' (+' + Math.ceil(self.shield) + ')' : '');
    $('xp-label').textContent = 'XP ' + Math.floor(self.xp) + ' / ' + self.xpNext;
    $('hud-level').textContent = 'LV ' + self.level;
    $('hud-biome').textContent = B.BIOMES[self.biome] ? B.BIOMES[self.biome].name : 'Garden';
    $('stat-armor').textContent = 'ARMOR ' + (self.mods ? self.mods.armor : 0);
    $('stat-regen').textContent = 'REGEN ' + (self.mods ? self.mods.regen : 0);
    $('stat-luck').textContent = 'LUCK ' + (self.mods ? self.mods.luck : 0);
    const attractEl = $('stat-attract');
    if (attractEl) attractEl.textContent = 'ATTRACT +' + (self.mods && self.mods.attraction ? self.mods.attraction : 0) + '%';
    $('map-coords').textContent = Math.round(self.x) + ', ' + Math.round(self.y);
    $('hud-avatar').style.background = self.color;
    $('hud-name').textContent = self.name;
    const hudAvatar = $('hud-avatar');
    hudAvatar.style.setProperty('--face-state', !self.alive ? 'dead' : self.hp / self.maxHp < 0.25 ? 'panic' : self.attack ? 'attack' : self.defense ? 'defense' : 'idle');
    if (state.lastSelfHp !== null && self.hp < state.lastSelfHp - 0.5) state.hurtFlash = 1;
    state.lastSelfHp = self.hp;
  }

  function updateBossBar(now) {
    const self = state.self;
    if (!self) return;
    const mobs = interpolators.mobs.all(now);
    let best = null;
    let bestD = Infinity;
    for (const mob of mobs) {
      if (!mob.boss || mob.rarity < 6) continue;
      const d = dist2(self.x, self.y, mob.x, mob.y);
      if (d < bestD && d < 1600 * 1600) { bestD = d; best = mob; }
    }
    state.boss = best;
    const panel = $('boss-panel');
    if (!best) { panel.classList.add('hidden'); return; }
    const def = B.MOB_BY_ID[best.defId];
    const rarity = B.getRarity(best.rarity);
    panel.classList.remove('hidden');
    $('boss-rarity').textContent = rarity.name.toUpperCase();
    $('boss-rarity').style.background = rarity.color;
    $('boss-rarity').style.color = best.rarity >= 5 ? '#142018' : '#fff';
    $('boss-name').textContent = def ? def.name : best.defId;
    $('boss-hp-text').textContent = Math.ceil(best.hp) + ' / ' + Math.ceil(best.maxHp);
    $('boss-fill').style.width = (best.maxHp > 0 ? clamp(best.hp / best.maxHp, 0, 1) * 100 : 0) + '%';
    $('boss-fill').style.background = 'linear-gradient(180deg, ' + rarity.color + ', #a51c4d)';
  }

  function renderLeaderboard() {
    const list = $('leaderboard');
    list.innerHTML = '';
    if (!state.leaderboard.length) {
      const li = document.createElement('li');
      li.className = 'empty-row';
      li.textContent = 'Waiting for players...';
      list.appendChild(li);
      return;
    }
    for (const entry of state.leaderboard) {
      const li = document.createElement('li');
      const rank = document.createElement('span'); rank.className = 'rank'; rank.textContent = entry.rank + '.';
      const name = document.createElement('span'); name.className = 'name'; name.textContent = entry.name; name.style.color = entry.color;
      const score = document.createElement('span'); score.className = 'score'; score.textContent = 'L' + entry.level + ' · ' + entry.xp;
      li.append(rank, name, score);
      list.appendChild(li);
    }
  }

  function toast(text, color) {
    const stack = $('toast-stack');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    el.style.borderColor = color || '#0e1710';
    stack.appendChild(el);
    while (stack.children.length > 5) stack.firstChild.remove();
    setTimeout(() => el.remove(), 4200);
  }

  function showAnnouncement(text, color) {
    const el = $('announcement');
    el.textContent = text;
    el.style.color = color || '#ffe65d';
    el.style.borderColor = color || '#0e1710';
    el.classList.add('show');
    clearTimeout(state.announcementTimer);
    state.announcementTimer = setTimeout(() => el.classList.remove('show'), 5000);
  }

  function updateDeathOverlay() {
    const self = state.self;
    if (!self) return;
    if (self.alive) {
      state.deathVisible = false;
      $('death-overlay').classList.add('hidden');
    } else {
      state.deathVisible = true;
      state.respawnIn = self.respawnIn;
      $('death-overlay').classList.remove('hidden');
      $('respawn-timer').textContent = Math.max(1, Math.ceil(self.respawnIn));
    }
  }

  // -------------------------------------------------------------------------
  // Chat
  // -------------------------------------------------------------------------
  function appendChat(message) {
    state.chat.messages.push(message);
    if (state.chat.messages.length > 90) state.chat.messages.shift();
    const box = $('chat-messages');
    const line = document.createElement('div');
    line.className = 'chat-line' + (message.system ? ' system' : '');
    if (message.system) {
      line.textContent = message.text;
    } else {
      const tag = document.createElement('span');
      tag.className = 'chat-tag';
      tag.textContent = message.channel === 'global' ? '[G]' : '[L]';
      const from = document.createElement('span');
      from.className = 'chat-from';
      from.textContent = message.from + ': ';
      from.style.color = message.color || '#fff';
      const text = document.createElement('span');
      text.textContent = message.text;
      line.append(tag, from, text);
    }
    box.appendChild(line);
    while (box.children.length > 90) box.firstChild.remove();
    box.scrollTop = box.scrollHeight;
    if (!message.system) sound.chat();
  }

  function sendChat() {
    const input = $('chat-input');
    const text = input.value.trim();
    if (!text) { input.blur(); return; }
    socket.emit('chat', { channel: state.chat.channel, text });
    input.value = '';
    input.blur();
  }

  function setChatChannel(channel) {
    state.chat.channel = channel;
    $('tab-local').classList.toggle('active', channel === 'local');
    $('tab-global').classList.toggle('active', channel === 'global');
    $('chat-channel-mark').textContent = channel === 'global' ? 'G' : 'L';
    $('chat-input').placeholder = channel === 'global' ? 'Message everyone...' : 'Message nearby flowers...';
  }

  // -------------------------------------------------------------------------
  // Crafting UI
  // -------------------------------------------------------------------------
  function openCraft() {
    state.craft.open = true;
    state.craft.selected = [];
    $('craft-modal').classList.remove('hidden');
    $('craft-result').textContent = '';
    renderCraft();
  }
  function closeCraft() {
    state.craft.open = false;
    $('craft-modal').classList.add('hidden');
  }

  function selectedCraftPetals() {
    return state.craft.selected.map(uid => findInventoryPetal(uid)).filter(Boolean);
  }

  function renderCraft() {
    const circle = $('craft-circle');
    circle.innerHTML = '';
    for (let i = 0; i < 5; i++) {
      const angle = -Math.PI / 2 + (i / 5) * TAU;
      const left = 50 + Math.cos(angle) * 35;
      const top = 50 + Math.sin(angle) * 35;
      const slot = document.createElement('button');
      slot.className = 'craft-slot empty';
      slot.style.left = left + '%';
      slot.style.top = top + '%';
      const found = state.craft.selected[i] ? findInventoryPetal(state.craft.selected[i]) : null;
      if (found) {
        slot.classList.remove('empty');
        slot.style.setProperty('--rarity', rarityColor(found.petal.rarity));
        slot.appendChild(petalIconCanvas(found.petal.petalId, found.petal.rarity));
        slot.title = B.PETAL_BY_ID[found.petal.petalId].name;
        slot.addEventListener('click', () => {
          state.craft.selected.splice(i, 1);
          renderCraft();
        });
      } else {
        slot.innerHTML = '<span class="craft-slot-x">+</span>';
      }
      circle.appendChild(slot);
    }
    const selected = selectedCraftPetals();
    const matching = selected.length === 5 && selected.every(item => item.petal.petalId === selected[0].petal.petalId && item.petal.rarity === selected[0].petal.rarity);
    const first = selected[0];
    const baseChance = first ? B.RARITIES[first.petal.rarity].craftChance : 0;
    const chance = first ? Math.min(0.95, baseChance + state.inventory.craftLuck) : 0;
    $('craft-chance').textContent = first ? Math.round(chance * 100) + '%' : '--';
    $('craft-luck').textContent = '+' + Math.round(state.inventory.craftLuck * 1000) / 10 + '%';
    $('craft-submit').disabled = !matching || (first && first.petal.rarity >= 7);
    $('craft-submit').textContent = matching ? (first.petal.rarity >= 7 ? 'MAX RARITY' : 'CRAFT ' + B.RARITIES[first.petal.rarity + 1].name.toUpperCase()) : 'CRAFT';
    const inventory = $('craft-inventory');
    inventory.innerHTML = '';
    const allItems = [];
    for (const row of ['active', 'reserve']) {
      (state.inventory[row] || []).forEach((petal, index) => {
        if (petal) allItems.push({ petal, row, index });
      });
    }
    const allGroups = groupInventoryItems(allItems);
    const readySets = allGroups.filter(group => group.items.length >= 5 && group.rarity < 7).length;
    const megaButton = $('mega-craft-submit');
    if (megaButton) {
      megaButton.disabled = readySets === 0;
      megaButton.textContent = readySets ? 'MEGA CRAFT ALL (' + readySets + ' SET' + (readySets === 1 ? '' : 'S') + ')' : 'MEGA CRAFT ALL';
    }

    const filters = state.craftFilters;
    const visibleItems = allItems.filter(item => petalMatchesFilters(item.petal, filters));
    const matchCount = $('craft-match-count');
    if (matchCount) matchCount.textContent = visibleItems.length + ' shown';

    const fillCraftGroup = group => {
      const current = selectedCraftPetals();
      const firstSelected = current[0];
      if (firstSelected && (firstSelected.petal.petalId !== group.petalId || firstSelected.petal.rarity !== group.rarity)) {
        toast('All five petals must be identical. Clear the circle first.', '#ff8585');
        return;
      }
      const groupUids = group.items.map(item => item.petal.uid);
      const selectedInGroup = state.craft.selected.filter(uid => groupUids.includes(uid));
      if (state.craft.selected.length >= 5 && selectedInGroup.length >= 5) {
        state.craft.selected = state.craft.selected.filter(uid => !groupUids.includes(uid));
        renderCraft();
        return;
      }
      for (const uid of groupUids) {
        if (state.craft.selected.length >= 5) break;
        if (!state.craft.selected.includes(uid)) state.craft.selected.push(uid);
      }
      renderCraft();
    };

    if (filters.grouped) {
      for (const group of groupInventoryItems(visibleItems)) {
        const petal = group.first.petal;
        const cell = document.createElement('button');
        const selectedCount = group.items.filter(item => state.craft.selected.includes(item.petal.uid)).length;
        const ready = group.items.length >= 5 && group.rarity < 7;
        cell.className = 'inv-cell' + (selectedCount ? ' selected' : '') + (ready ? ' craft-ready' : '');
        cell.style.setProperty('--rarity', rarityColor(petal.rarity));
        cell.appendChild(petalIconCanvas(petal.petalId, petal.rarity));
        const tag = document.createElement('span');
        tag.className = 'inv-row';
        tag.textContent = group.first.row === 'active' ? 'A' + (group.first.index + 1) : 'B' + (group.first.index + 1);
        cell.appendChild(tag);
        const badge = document.createElement('span');
        badge.className = 'inv-count';
        badge.textContent = '×' + group.items.length;
        cell.appendChild(badge);
        cell.title = B.getRarity(petal.rarity).name + ' ' + B.PETAL_BY_ID[petal.petalId].name + ' ×' + group.items.length +
          (ready ? ' — click to fill the circle' : '');
        cell.addEventListener('click', () => fillCraftGroup(group));
        inventory.appendChild(cell);
      }
      if (!visibleItems.length) {
        const empty = document.createElement('div');
        empty.className = 'squad-empty';
        empty.textContent = 'No petals match your search.';
        inventory.appendChild(empty);
      }
    } else {
      for (const item of visibleItems) {
        const petal = item.petal;
        const cell = document.createElement('button');
        cell.className = 'inv-cell' + (state.craft.selected.includes(petal.uid) ? ' selected' : '');
        cell.style.setProperty('--rarity', rarityColor(petal.rarity));
        cell.appendChild(petalIconCanvas(petal.petalId, petal.rarity));
        const tag = document.createElement('span');
        tag.className = 'inv-row';
        tag.textContent = item.row === 'active' ? 'A' + (item.index + 1) : 'B' + (item.index + 1);
        cell.appendChild(tag);
        cell.title = B.getRarity(petal.rarity).name + ' ' + B.PETAL_BY_ID[petal.petalId].name;
        cell.addEventListener('click', () => toggleCraftPetal(petal.uid));
        inventory.appendChild(cell);
      }
      if (!visibleItems.length) {
        const empty = document.createElement('div');
        empty.className = 'squad-empty';
        empty.textContent = 'No petals match your search.';
        inventory.appendChild(empty);
      }
    }
  }

  function toggleCraftPetal(uid) {
    const index = state.craft.selected.indexOf(uid);
    if (index >= 0) { state.craft.selected.splice(index, 1); renderCraft(); return; }
    if (state.craft.selected.length >= 5) { toast('The crafting circle is full.', '#ffe65d'); return; }
    const found = findInventoryPetal(uid);
    if (!found) return;
    const first = selectedCraftPetals()[0];
    if (first && (first.petal.petalId !== found.petal.petalId || first.petal.rarity !== found.petal.rarity)) {
      toast('All five petals must be identical.', '#ff8585');
      return;
    }
    state.craft.selected.push(uid);
    renderCraft();
  }

  function updateCraftLive() {
    $('craft-luck').textContent = '+' + Math.round(state.inventory.craftLuck * 1000) / 10 + '%';
  }

  // -------------------------------------------------------------------------
  // Inventory UI - equip backpack petals into the active ring
  // -------------------------------------------------------------------------
  function openInventory() {
    state.inventoryOpen = true;
    $('inventory-modal').classList.remove('hidden');
    renderInventory();
  }
  function closeInventory() {
    state.inventoryOpen = false;
    $('inventory-modal').classList.add('hidden');
  }

  function petalMatchesFilters(petal, filters) {
    if (!petal) return false;
    if (filters.rarity >= 0 && petal.rarity !== filters.rarity) return false;
    const def = B.PETAL_BY_ID[petal.petalId];
    if (!def) return false;
    if (filters.category && filters.category !== 'all' && def.category !== filters.category) return false;
    const query = (filters.query || '').trim().toLowerCase();
    if (query) {
      const haystack = (def.name + ' ' + B.getRarity(petal.rarity).name + ' ' + def.category).toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  }

  function sortInventoryPetals(items, sort) {
    const list = items.slice();
    const score = item => {
      const data = B.getPetalStats(item.petal.petalId, item.petal.rarity);
      return data ? data.stats.damage * 10 + data.stats.durability : 0;
    };
    if (sort === 'rarityDesc') list.sort((a, b) => b.petal.rarity - a.petal.rarity || score(b) - score(a));
    else if (sort === 'rarityAsc') list.sort((a, b) => a.petal.rarity - b.petal.rarity || score(b) - score(a));
    else if (sort === 'damageDesc') list.sort((a, b) => score(b) - score(a));
    else if (sort === 'nameAsc') list.sort((a, b) => B.PETAL_BY_ID[a.petal.petalId].name.localeCompare(B.PETAL_BY_ID[b.petal.petalId].name));
    return list;
  }

  function groupInventoryItems(items) {
    const groups = new Map();
    for (const item of items) {
      const key = item.petal.petalId + '|' + item.petal.rarity;
      if (!groups.has(key)) groups.set(key, { petalId: item.petal.petalId, rarity: item.petal.rarity, items: [], first: item });
      groups.get(key).items.push(item);
    }
    return [...groups.values()];
  }

  function buildRarityChips(containerId, onChange) {
    const container = $(containerId);
    if (!container) return;
    container.innerHTML = '';
    const makeChip = (label, value, color) => {
      const chip = document.createElement('button');
      chip.className = 'rarity-chip' + (value === -1 ? ' active' : '');
      chip.dataset.value = String(value);
      chip.innerHTML = '<i style="--chip:' + color + '"></i>' + label;
      chip.addEventListener('click', () => {
        container.querySelectorAll('.rarity-chip').forEach(el => el.classList.toggle('active', el === chip));
        onChange(value);
      });
      container.appendChild(chip);
    };
    makeChip('All', -1, '#999999');
    B.RARITIES.forEach((rarity, index) => makeChip(rarity.name, index, rarity.color));
  }

  function equipBestPetals() {
    const emptySlots = [];
    for (let i = 0; i < state.inventory.unlocked; i++) if (!state.inventory.active[i]) emptySlots.push(i);
    if (!emptySlots.length) { toast('All unlocked ring slots are full. Unequip something first.', '#ffe65d'); return; }
    const candidates = [];
    state.inventory.reserve.forEach((petal, index) => {
      if (!petal) return;
      const data = B.getPetalStats(petal.petalId, petal.rarity);
      if (data) candidates.push({ petal, index, score: petal.rarity * 10000 + data.stats.damage * 10 + data.stats.durability });
    });
    candidates.sort((a, b) => b.score - a.score);
    let equipped = 0;
    for (const slot of emptySlots) {
      const next = candidates.shift();
      if (!next) break;
      socket.emit('equipPetal', { uid: next.petal.uid, slot });
      equipped++;
    }
    if (equipped) toast('Equipped ' + equipped + ' best petal' + (equipped === 1 ? '' : 's') + '!', '#7eef6d');
    else toast('No petals in your backpack to equip.', '#ff8585');
  }

  function firstEmptyActiveSlot() {
    for (let i = 0; i < state.inventory.unlocked; i++) if (!state.inventory.active[i]) return i;
    return -1;
  }

  function renderInventory() {
    const activeBox = $('inventory-active');
    const grid = $('inventory-grid');
    if (!activeBox || !grid) return;
    activeBox.innerHTML = '';
    grid.innerHTML = '';
    const owned = state.inventory.active.filter(Boolean).length + state.inventory.reserve.filter(Boolean).length;
    $('inventory-count').textContent = owned;
    $('inventory-unlocked').textContent = state.inventory.unlocked + ' / 10 SLOTS UNLOCKED';

    state.inventory.active.forEach((petal, index) => {
      const locked = index >= state.inventory.unlocked;
      const button = document.createElement('button');
      button.className = 'inv-slot-equip' + (petal ? '' : ' empty') + (locked ? ' locked' : '') +
        (petal && petal.uid === state.selectedInvUid ? ' selected' : '');
      button.dataset.slot = String(index);
      if (petal) {
        button.style.setProperty('--rarity', rarityColor(petal.rarity));
        button.appendChild(petalIconCanvas(petal.petalId, petal.rarity));
        const key = document.createElement('span');
        key.className = 'slot-key';
        key.textContent = (index + 1) % 10;
        button.appendChild(key);
        button.title = B.getRarity(petal.rarity).name + ' ' + B.PETAL_BY_ID[petal.petalId].name + ' (equipped)';
      } else {
        button.innerHTML = locked ? '<span class="slot-lock">×</span>' : '';
        const key = document.createElement('span');
        key.className = 'slot-key';
        key.textContent = (index + 1) % 10;
        button.appendChild(key);
      }
      button.addEventListener('mouseenter', () => { state.hoverSlot = { row: 'active', index }; refreshTooltip(); });
      button.addEventListener('mouseleave', () => { state.hoverSlot = null; $('tooltip').classList.add('hidden'); });
      button.addEventListener('click', () => {
        if (locked) { toast('Slot ' + (index + 1) + ' unlocks at a higher level.', '#ffe65d'); return; }
        const selectedFound = state.selectedInvUid ? findInventoryPetal(state.selectedInvUid) : null;
        if (selectedFound && selectedFound.row === 'reserve') {
          socket.emit('equipPetal', { uid: state.selectedInvUid, slot: index });
          state.selectedInvUid = null;
        } else if (petal && petal.uid === state.selectedInvUid) {
          socket.emit('unequipPetal', index);
          state.selectedInvUid = null;
        } else if (petal) {
          state.selectedInvUid = petal.uid;
          renderInventory();
        }
      });
      activeBox.appendChild(button);
    });

    const dexTab = $('inv-view-dex');
    const backpackTab = $('inv-view-backpack');
    if (dexTab) dexTab.classList.toggle('active', state.invView === 'dex');
    if (backpackTab) backpackTab.classList.toggle('active', state.invView !== 'dex');

    if (state.invView === 'dex') {
      const owned = new Map();
      for (const petal of state.inventory.active.concat(state.inventory.reserve)) {
        if (!petal) continue;
        const entry = owned.get(petal.petalId) || { count: 0, best: -1 };
        entry.count++;
        entry.best = Math.max(entry.best, petal.rarity);
        owned.set(petal.petalId, entry);
      }
      const dexFilters = state.invFilters;
      const dexQuery = (dexFilters.query || '').trim().toLowerCase();
      let dexItems = B.PETALS.map(def => {
        const info = owned.get(def.id);
        return { def, count: info ? info.count : 0, best: info ? info.best : -1 };
      }).filter(item => {
        if (dexFilters.category !== 'all' && item.def.category !== dexFilters.category) return false;
        if (dexFilters.rarity >= 0 && item.best !== dexFilters.rarity) return false;
        if (dexQuery) {
          const haystack = (item.def.name + ' ' + (item.def.biome || 'garden') + ' ' + item.def.category).toLowerCase();
          if (!haystack.includes(dexQuery)) return false;
        }
        return true;
      });
      if (dexFilters.sort === 'nameAsc') dexItems.sort((a, b) => a.def.name.localeCompare(b.def.name));
      else if (dexFilters.sort === 'damageDesc') dexItems.sort((a, b) => {
        const da = B.getPetalStats(a.def.id, Math.max(0, a.best));
        const db = B.getPetalStats(b.def.id, Math.max(0, b.best));
        return (db ? db.stats.damage : 0) - (da ? da.stats.damage : 0);
      });
      else if (dexFilters.sort === 'rarityAsc') dexItems.sort((a, b) => a.best - b.best || a.def.name.localeCompare(b.def.name));
      else dexItems.sort((a, b) => b.best - a.best || a.def.name.localeCompare(b.def.name));
      const dexMatch = $('inventory-match-count');
      if (dexMatch) dexMatch.textContent = dexItems.length + ' of ' + B.PETALS.length + ' petals';
      for (const item of dexItems) {
        const rarity = Math.max(0, item.best);
        const origin = item.def.biome && B.BIOMES[item.def.biome] ? B.BIOMES[item.def.biome].name : 'Garden';
        const button = document.createElement('button');
        button.className = 'inv-cell' + (item.count ? '' : ' dex-unowned') +
          (state.dexSelectedId === item.def.id ? ' dex-selected' : '');
        button.style.setProperty('--rarity', rarityColor(rarity));
        button.appendChild(petalIconCanvas(item.def.id, rarity));
        if (item.count > 0) {
          const badge = document.createElement('span');
          badge.className = 'inv-count';
          badge.textContent = '×' + item.count;
          button.appendChild(badge);
        }
        button.title = item.def.name + ' — ' +
          (item.count ? 'owned ×' + item.count + ' · best ' + B.getRarity(item.best).name : 'not owned yet') +
          ' · from the ' + origin;
        button.addEventListener('click', () => {
          state.dexSelectedId = item.def.id;
          renderInventory();
        });
        grid.appendChild(button);
      }
      if (!dexItems.length) {
        const empty = document.createElement('div');
        empty.className = 'squad-empty';
        empty.textContent = 'No petals match your search.';
        grid.appendChild(empty);
      }
    } else {
    const reserve = state.inventory.reserve || [];
    const filters = state.invFilters;
    const reserveItems = [];
    reserve.forEach((petal, index) => { if (petal) reserveItems.push({ petal, row: 'reserve', index }); });
    const visibleItems = sortInventoryPetals(reserveItems.filter(item => petalMatchesFilters(item.petal, filters)), filters.sort);
    const matchCount = $('inventory-match-count');
    if (matchCount) matchCount.textContent = visibleItems.length + ' match' + (visibleItems.length === 1 ? '' : 'es');

    const makeBackpackCell = (petal, index, count, representativeUid) => {
      const button = document.createElement('button');
      const isSelected = petal.uid === state.selectedInvUid ||
        (representativeUid && representativeUid === state.selectedInvUid);
      button.className = 'inv-cell' + (isSelected ? ' selected' : '');
      button.dataset.slot = String(index);
      button.style.setProperty('--rarity', rarityColor(petal.rarity));
      button.appendChild(petalIconCanvas(petal.petalId, petal.rarity));
      const tag = document.createElement('span');
      tag.className = 'inv-row';
      tag.textContent = 'B' + (index + 1);
      button.appendChild(tag);
      if (count > 1) {
        const badge = document.createElement('span');
        badge.className = 'inv-count';
        badge.textContent = '×' + count;
        button.appendChild(badge);
      }
      button.title = B.getRarity(petal.rarity).name + ' ' + B.PETAL_BY_ID[petal.petalId].name + (count > 1 ? ' ×' + count : '');
      button.addEventListener('mouseenter', () => { state.hoverSlot = { row: 'reserve', index }; refreshTooltip(); });
      button.addEventListener('mouseleave', () => { state.hoverSlot = null; $('tooltip').classList.add('hidden'); });
      button.addEventListener('click', () => {
        const selectedFound = state.selectedInvUid ? findInventoryPetal(state.selectedInvUid) : null;
        if (selectedFound && selectedFound.row === 'active') {
          socket.emit('unequipPetal', selectedFound.index);
          state.selectedInvUid = null;
          return;
        }
        const nextUid = representativeUid || petal.uid;
        state.selectedInvUid = state.selectedInvUid === nextUid ? null : nextUid;
        renderInventory();
      });
      button.addEventListener('dblclick', () => {
        let slot = firstEmptyActiveSlot();
        if (slot < 0) slot = state.inventory.selected;
        socket.emit('equipPetal', { uid: representativeUid || petal.uid, slot });
        state.selectedInvUid = null;
      });
      return button;
    };

    if (filters.grouped) {
      for (const group of groupInventoryItems(visibleItems)) {
        grid.appendChild(makeBackpackCell(group.first.petal, group.first.index, group.items.length, group.first.petal.uid));
      }
      if (!visibleItems.length) {
        const empty = document.createElement('div');
        empty.className = 'squad-empty';
        empty.textContent = 'No petals match your search.';
        grid.appendChild(empty);
      }
    } else {
      for (const item of visibleItems) grid.appendChild(makeBackpackCell(item.petal, item.index, 1, item.petal.uid));
      if (!visibleItems.length) {
        const empty = document.createElement('div');
        empty.className = 'squad-empty';
        empty.textContent = 'No petals match your search.';
        grid.appendChild(empty);
      }
    }
    }

    const info = $('inventory-selected-info');
    let dexHandled = false;
    if (state.invView === 'dex' && state.dexSelectedId) {
      const def = B.PETAL_BY_ID[state.dexSelectedId];
      if (def) {
        dexHandled = true;
        const ownedList = state.inventory.active.concat(state.inventory.reserve).filter(p => p && p.petalId === def.id);
        const bestRarity = ownedList.length ? Math.max(...ownedList.map(p => p.rarity)) : 0;
        const data = B.getPetalStats(def.id, bestRarity);
        const origin = def.biome && B.BIOMES[def.biome] ? B.BIOMES[def.biome].name : 'Garden';
        info.innerHTML = '<strong style="color:' + rarityColor(bestRarity) + '">' +
          escapeHtml(B.getRarity(bestRarity).name + ' ' + def.name) + '</strong> · ' +
          (ownedList.length ? 'owned ×' + ownedList.length : 'not owned yet') + '<br>' +
          Math.round(data.stats.damage) + ' dmg · ' + Math.round(data.stats.durability) + ' durability · ' +
          data.stats.reload.toFixed(1) + 's reload<br>Found in: ' + escapeHtml(origin) +
          ' · ' + escapeHtml(def.description);
      }
    }
    const found = dexHandled ? null : (state.selectedInvUid ? findInventoryPetal(state.selectedInvUid) : null);
    if (dexHandled) {
      // Petaldex detail already written above.
    } else if (found) {
      const data = B.getPetalStats(found.petal.petalId, found.petal.rarity);
      info.innerHTML = '<strong style="color:' + rarityColor(found.petal.rarity) + '">' +
        escapeHtml(B.getRarity(found.petal.rarity).name + ' ' + data.name) + '</strong> · ' +
        Math.round(data.stats.damage) + ' dmg · ' + Math.round(found.petal.maxHp) + ' durability' +
        (found.row === 'reserve' ? '<br>Now click a ring slot above to equip it.' : '<br>Click this slot again, or an empty backpack slot, to unequip.');
    } else {
      info.textContent = 'Select a backpack petal, then a ring slot. Double-click a backpack petal to equip it instantly.';
    }
  }

  // -------------------------------------------------------------------------
  // Squad UI
  // -------------------------------------------------------------------------
  function openSquad() {
    state.squadOpen = true;
    $('squad-modal').classList.remove('hidden');
    renderSquad();
  }
  function closeSquad() {
    state.squadOpen = false;
    $('squad-modal').classList.add('hidden');
  }

  function renderSquad() {
    const content = $('squad-content');
    content.innerHTML = '';
    if (!state.squad) {
      const empty = document.createElement('div');
      empty.className = 'squad-empty';
      empty.textContent = 'No squad yet. Create one or join a friend with a squad code.';
      content.appendChild(empty);
      const actions = document.createElement('div');
      actions.className = 'squad-actions';
      const create = document.createElement('button');
      create.className = 'mini-button';
      create.textContent = 'CREATE SQUAD';
      create.addEventListener('click', () => socket.emit('squad', { action: 'create' }));
      const input = document.createElement('input');
      input.className = 'text-input';
      input.placeholder = 'SQUAD CODE';
      input.maxLength = 6;
      const join = document.createElement('button');
      join.className = 'mini-button blue';
      join.textContent = 'JOIN';
      join.addEventListener('click', () => {
        if (input.value.trim()) socket.emit('squad', { action: 'join', code: input.value.trim() });
      });
      input.addEventListener('keydown', event => { if (event.key === 'Enter') join.click(); });
      actions.append(create, input, join);
      content.appendChild(actions);
    } else {
      const codeBox = document.createElement('div');
      codeBox.className = 'squad-code-box';
      codeBox.innerHTML = '<span>SQUAD CODE</span><strong>' + escapeHtml(state.squad.code) + '</strong>';
      content.appendChild(codeBox);
      const members = document.createElement('div');
      members.className = 'squad-members';
      for (const member of state.squad.members) {
        const row = document.createElement('div');
        row.className = 'squad-member';
        row.innerHTML = '<span class="dot" style="--member-color:' + escapeHtml(member.color) + '"></span><span>' + escapeHtml(member.name) + ' · Lv ' + member.level + '</span>' + (member.leader ? '<span class="leader-tag">LEADER</span>' : '');
        members.appendChild(row);
      }
      content.appendChild(members);
      const actions = document.createElement('div');
      actions.className = 'squad-actions';
      const leave = document.createElement('button');
      leave.className = 'mini-button danger';
      leave.textContent = 'LEAVE SQUAD';
      leave.addEventListener('click', () => socket.emit('squad', { action: 'leave' }));
      actions.appendChild(leave);
      content.appendChild(actions);
    }

    const nearbySquads = (state.nearbySquads || []).filter(item => item.size < 4);
    if (nearbySquads.length) {
      const heading = document.createElement('div');
      heading.className = 'craft-inventory-heading';
      heading.style.marginTop = '12px';
      heading.innerHTML = '<span>NEARBY SQUADS</span><span>Join instantly</span>';
      content.appendChild(heading);
      const list = document.createElement('div');
      list.className = 'nearby-squad-list';
      for (const nearby of nearbySquads) {
        const row = document.createElement('div');
        row.className = 'nearby-squad';
        const info = document.createElement('div');
        info.className = 'squad-info';
        info.innerHTML = '<strong>' + escapeHtml(nearby.members.join(', ')) + '</strong><span>' +
          escapeHtml(B.BIOMES[nearby.biome] ? B.BIOMES[nearby.biome].name : nearby.biome) + ' · ' + nearby.size + '/4 · Code ' + escapeHtml(nearby.code) + '</span>';
        const join = document.createElement('button');
        join.className = 'mini-button blue';
        join.textContent = 'JOIN';
        join.addEventListener('click', () => socket.emit('squad', { action: 'join', code: nearby.code }));
        row.append(info, join);
        list.appendChild(row);
      }
      content.appendChild(list);
    }

    const nearbyBots = (state.nearbyBots || []).filter(bot => !bot.inSquad);
    if (nearbyBots.length) {
      const heading = document.createElement('div');
      heading.className = 'craft-inventory-heading';
      heading.style.marginTop = '12px';
      heading.innerHTML = '<span>FLOWER BOTS NEAR YOU</span><span>Invite to your squad</span>';
      content.appendChild(heading);
      const list = document.createElement('div');
      list.className = 'nearby-squad-list';
      for (const botInfo of nearbyBots.slice(0, 4)) {
        const row = document.createElement('div');
        row.className = 'nearby-squad';
        const info = document.createElement('div');
        info.className = 'squad-info';
        info.innerHTML = '<strong>' + escapeHtml(botInfo.name) + ' · Lv ' + botInfo.level + '</strong><span>' +
          escapeHtml(B.BIOMES[botInfo.biome] ? B.BIOMES[botInfo.biome].name : botInfo.biome) + ' · ' + botInfo.distance + 'm away</span>';
        const invite = document.createElement('button');
        invite.className = 'mini-button';
        invite.textContent = 'INVITE';
        invite.addEventListener('click', () => socket.emit('squadInviteBot', botInfo.id));
        row.append(info, invite);
        list.appendChild(row);
      }
      content.appendChild(list);
    }
  }

  // -------------------------------------------------------------------------
  // Canvas sizing, camera and world-space helpers
  // -------------------------------------------------------------------------
  function resize() {
    state.view.width = window.innerWidth;
    state.view.height = window.innerHeight;
    canvas.width = Math.round(state.view.width * DPR);
    canvas.height = Math.round(state.view.height * DPR);
    canvas.style.width = state.view.width + 'px';
    canvas.style.height = state.view.height + 'px';
    minimap.width = Math.round(190 * DPR);
    minimap.height = Math.round(190 * DPR);
    minimapCtx.setTransform(DPR, 0, 0, DPR, 0, 0);
    if (state.joined) socket.emit('viewport', { w: state.view.width, h: state.view.height });
  }

  function updateSelfRender(dt) {
    if (!state.self) return;
    if (!state.selfRender || !state.self.alive) {
      state.selfRender = {
        x: state.self.x, y: state.self.y, angle: state.self.angle,
        hp: state.self.hp, maxHp: state.self.maxHp, shield: state.self.shield
      };
      return;
    }
    const target = state.self;
    const distance = Math.hypot(target.x - state.selfRender.x, target.y - state.selfRender.y);
    if (distance > 260) {
      state.selfRender.x = target.x;
      state.selfRender.y = target.y;
      state.selfRender.angle = target.angle;
    } else {
      state.selfRender.x = expLerp(state.selfRender.x, target.x, 22, dt);
      state.selfRender.y = expLerp(state.selfRender.y, target.y, 22, dt);
      state.selfRender.angle = lerpAngle(state.selfRender.angle, target.angle, 1 - Math.exp(-18 * dt));
    }
    state.selfRender.hp = expLerp(state.selfRender.hp, target.hp, 14, dt);
    state.selfRender.maxHp = target.maxHp;
    state.selfRender.shield = expLerp(state.selfRender.shield, target.shield, 14, dt);
  }

  function targetZoom() {
    const base = Math.min(state.view.width / 1450, state.view.height / 820);
    const fov = state.self && state.self.mods ? state.self.mods.fov : 1;
    return clamp(base / Math.max(1, fov), 0.52, 1.55);
  }

  function updateCamera(dt) {
    const focus = state.selfRender || { x: B.WORLD.CENTER, y: B.WORLD.CENTER };
    const snap = Math.hypot(focus.x - state.camera.x, focus.y - state.camera.y) > 500;
    const rate = snap ? 80 : 9;
    state.camera.x = expLerp(state.camera.x, focus.x, rate, dt);
    state.camera.y = expLerp(state.camera.y, focus.y, rate, dt);
    state.camera.zoom = expLerp(state.camera.zoom, targetZoom(), 6, dt);
    const halfW = state.view.width / (2 * state.camera.zoom);
    const halfH = state.view.height / (2 * state.camera.zoom);
    state.camera.x = clamp(state.camera.x, halfW, B.WORLD.SIZE - halfW);
    state.camera.y = clamp(state.camera.y, halfH, B.WORLD.SIZE - halfH);
  }

  function updateMouseWorld() {
    state.mouse.worldX = state.camera.x + (state.mouse.x - state.view.width / 2) / state.camera.zoom;
    state.mouse.worldY = state.camera.y + (state.mouse.y - state.view.height / 2) / state.camera.zoom;
  }

  function viewBounds(padding = 120) {
    const halfW = state.view.width / (2 * state.camera.zoom) + padding;
    const halfH = state.view.height / (2 * state.camera.zoom) + padding;
    return {
      left: state.camera.x - halfW,
      right: state.camera.x + halfW,
      top: state.camera.y - halfH,
      bottom: state.camera.y + halfH,
      width: halfW * 2,
      height: halfH * 2
    };
  }

  function visible(x, y, radius, bounds) {
    return x + radius >= bounds.left && x - radius <= bounds.right && y + radius >= bounds.top && y - radius <= bounds.bottom;
  }

  // -------------------------------------------------------------------------
  // Ground, biome textures, hazards and static world
  // -------------------------------------------------------------------------
  function drawGround(bounds) {
    const tile = B.WORLD.TILE;
    const startX = Math.floor(bounds.left / tile) - 1;
    const endX = Math.floor(bounds.right / tile) + 1;
    const startY = Math.floor(bounds.top / tile) - 1;
    const endY = Math.floor(bounds.bottom / tile) + 1;
    for (let ty = startY; ty <= endY; ty++) {
      for (let tx = startX; tx <= endX; tx++) {
        const x = tx * tile;
        const y = ty * tile;
        const biome = B.getBiomeAt(x + tile / 2, y + tile / 2);
        const info = B.BIOMES[biome];
        const h = hash2(tx, ty, 19);
        ctx.fillStyle = info.color;
        ctx.fillRect(x, y, tile + 1, tile + 1);
        ctx.fillStyle = h > 0.5 ? 'rgba(255,255,255,0.027)' : 'rgba(0,0,0,0.027)';
        ctx.fillRect(x, y, tile + 1, tile + 1);
        drawBiomeTile(x, y, tile, biome, tx, ty, h);
      }
    }
  }

  function drawBiomeTile(x, y, tile, biome, tx, ty, h) {
    ctx.save();
    if (biome === 'garden') {
      ctx.strokeStyle = 'rgba(39, 100, 45, 0.28)';
      ctx.lineWidth = 1.2;
      for (let i = 0; i < 4; i++) {
        const px = x + hash2(tx, ty, i + 2) * tile;
        const py = y + hash2(tx, ty, i + 12) * tile;
        ctx.beginPath(); ctx.moveTo(px, py); ctx.quadraticCurveTo(px + 2, py - 5, px + 4, py - 8); ctx.stroke();
      }
      if (h > 0.91) {
        const px = x + tile * 0.35;
        const py = y + tile * 0.42;
        ctx.fillStyle = h > 0.96 ? '#ffe65d' : '#f4a6c1';
        for (let i = 0; i < 5; i++) {
          const a = i / 5 * TAU;
          ctx.beginPath(); ctx.arc(px + Math.cos(a) * 4, py + Math.sin(a) * 4, 3, 0, TAU); ctx.fill();
        }
        ctx.fillStyle = '#fff3a4'; ctx.beginPath(); ctx.arc(px, py, 2.6, 0, TAU); ctx.fill();
      }
    } else if (biome === 'desert') {
      ctx.strokeStyle = 'rgba(130, 92, 42, 0.24)';
      ctx.lineWidth = 2;
      const offset = hash2(tx, ty, 31) * 22;
      ctx.beginPath();
      ctx.moveTo(x - 4, y + 24 + offset);
      ctx.bezierCurveTo(x + 18, y + 11 + offset, x + 47, y + 35 + offset, x + tile + 6, y + 19 + offset);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255, 238, 177, 0.23)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, y + 55 + offset * 0.4);
      ctx.quadraticCurveTo(x + 35, y + 45 + offset * 0.4, x + tile, y + 60 + offset * 0.4);
      ctx.stroke();
      if (h > 0.94) {
        ctx.fillStyle = '#8f6d3a';
        ctx.beginPath(); ctx.ellipse(x + 30, y + 31, 5, 2.5, 0.4, 0, TAU); ctx.fill();
      }
    } else if (biome === 'jungle') {
      ctx.fillStyle = 'rgba(16, 60, 31, 0.28)';
      for (let i = 0; i < 3; i++) {
        const px = x + hash2(tx, ty, 40 + i) * tile;
        const py = y + hash2(tx, ty, 50 + i) * tile;
        ctx.beginPath(); ctx.ellipse(px, py, 7 + h * 4, 3.4, hash2(tx, ty, 60 + i) * TAU, 0, TAU); ctx.fill();
      }
      ctx.fillStyle = 'rgba(96, 180, 91, 0.19)';
      ctx.beginPath(); ctx.arc(x + 25 + h * 28, y + 24 + h * 24, 4, 0, TAU); ctx.fill();
    } else if (biome === 'ocean') {
      ctx.strokeStyle = 'rgba(190, 239, 245, 0.21)';
      ctx.lineWidth = 1.5;
      for (let i = 0; i < 2; i++) {
        const py = y + 18 + i * 32 + h * 12;
        ctx.beginPath();
        ctx.moveTo(x - 5, py);
        ctx.quadraticCurveTo(x + 20, py - 6, x + 40, py);
        ctx.quadraticCurveTo(x + 60, py + 6, x + tile + 5, py);
        ctx.stroke();
      }
      if (h > 0.9) {
        ctx.strokeStyle = 'rgba(210, 250, 255, 0.33)';
        ctx.beginPath(); ctx.arc(x + 38, y + 40, 5, 0, TAU); ctx.stroke();
      }
    } else if (biome === 'meadow') {
      ctx.strokeStyle = 'rgba(77, 122, 53, 0.3)'; ctx.lineWidth = 1.2;
      for (let i = 0; i < 5; i++) {
        const px = x + hash2(tx, ty, i + 3) * tile;
        const py = y + hash2(tx, ty, i + 13) * tile;
        ctx.beginPath(); ctx.moveTo(px, py); ctx.quadraticCurveTo(px + 3, py - 6, px + 6, py - 9); ctx.stroke();
      }
      if (h > 0.88) {
        ctx.fillStyle = '#ffd65d';
        ctx.beginPath(); ctx.arc(x + 30, y + 28, 3, 0, TAU); ctx.fill();
      }
    } else if (biome === 'tundra') {
      ctx.strokeStyle = 'rgba(110, 147, 163, 0.5)'; ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(x + 6, y + 12 + h * 20); ctx.lineTo(x + 25, y + 24 + h * 10); ctx.lineTo(x + 40, y + 16); ctx.lineTo(x + 58, y + 30);
      ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.5)';
      ctx.beginPath(); ctx.ellipse(x + 20 + h * 20, y + 42, 10, 4, 0.2, 0, TAU); ctx.fill();
    } else if (biome === 'volcano') {
      ctx.strokeStyle = 'rgba(255, 122, 61, 0.55)'; ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x + 4, y + 40); ctx.lineTo(x + 24, y + 26); ctx.lineTo(x + 34, y + 38); ctx.lineTo(x + 60, y + 20);
      ctx.stroke();
      ctx.fillStyle = 'rgba(40, 16, 10, 0.45)';
      ctx.beginPath(); ctx.ellipse(x + 32, y + 34, 16, 7, 0.3, 0, TAU); ctx.fill();
    } else if (biome === 'void') {
      ctx.fillStyle = 'rgba(199, 109, 255, 0.35)';
      for (let i = 0; i < 3; i++) { ctx.beginPath(); ctx.arc(x + 12 + hash2(tx, ty, i + 7) * 40, y + 12 + hash2(tx, ty, i + 17) * 40, 1.8, 0, TAU); ctx.fill(); }
      ctx.strokeStyle = 'rgba(138, 111, 214, 0.5)'; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(x + 32, y + 32, 14 + h * 8, h * 3, h * 3 + 2); ctx.stroke();
    } else if (biome === 'crystal') {
      ctx.strokeStyle = 'rgba(127, 242, 216, 0.55)'; ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x + 4, y + 50); ctx.lineTo(x + 30, y + 14); ctx.lineTo(x + 60, y + 52);
      ctx.moveTo(x + 30, y + 14); ctx.lineTo(x + 32, y + 50);
      ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.35)';
      ctx.beginPath(); ctx.arc(x + 30, y + 16, 3, 0, TAU); ctx.fill();
    } else if (biome === 'sky') {
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      for (let i = 0; i < 3; i++) {
        const cx = x + 10 + hash2(tx, ty, i + 41) * 44;
        const cy = y + 14 + hash2(tx, ty, i + 51) * 36;
        ctx.beginPath(); ctx.ellipse(cx, cy, 12, 5, 0, 0, TAU); ctx.fill();
        ctx.beginPath(); ctx.ellipse(cx + 7, cy - 3, 8, 4, 0, 0, TAU); ctx.fill();
      }
      ctx.strokeStyle = 'rgba(120,180,220,0.5)'; ctx.lineWidth = 2;
      const wy = y + 18 + h * 22;
      ctx.beginPath(); ctx.moveTo(x, wy); ctx.quadraticCurveTo(x + 32, wy - 7, x + tile, wy + 3); ctx.stroke();
    } else if (biome === 'nether') {
      ctx.strokeStyle = 'rgba(255,122,61,0.6)'; ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x + 2, y + 34); ctx.lineTo(x + 22, y + 22); ctx.lineTo(x + 34, y + 36); ctx.lineTo(x + 62, y + 18);
      ctx.stroke();
      ctx.fillStyle = 'rgba(20,6,4,0.5)';
      ctx.beginPath(); ctx.ellipse(x + 30, y + 30, 15, 6, 0.4, 0, TAU); ctx.fill();
    } else {
      ctx.fillStyle = 'rgba(15, 19, 22, 0.32)';
      const row = Math.floor(y / 24);
      const offset = row % 2 ? 20 : 0;
      for (let by = 0; by < tile; by += 24) {
        ctx.fillRect(x, y + by, tile, 2);
        for (let bx = 0; bx < tile; bx += 40) ctx.fillRect(x + bx + offset, y + by, 2, 24);
      }
      if (h > 0.86) {
        ctx.fillStyle = 'rgba(80, 120, 68, 0.3)';
        ctx.beginPath(); ctx.ellipse(x + 30, y + 33, 15, 6, 0.4, 0, TAU); ctx.fill();
      }
    }
    drawPixelTileDetails(x, y, tile, biome, tx, ty, h);
    ctx.restore();
  }

  // Chunky deterministic pixel clusters on top of each biome tile, in the spirit
  // of dense pixel-art MMORPG ground: stepped highlights, cracks, sparkles, foam.
  function drawPixelTileDetails(x, y, tile, biome, tx, ty, h) {
    const snap = (base, seed, span) => Math.round((base + hash2(tx, ty, seed) * span) / 4) * 4;
    const px = (rx, ry, w, hh, color) => { ctx.fillStyle = color; ctx.fillRect(rx, ry, w, hh); };
    if (biome === 'garden' || biome === 'meadow') {
      for (let i = 0; i < 5; i++) {
        const gx = snap(x + 4, i + 3, tile - 10);
        const gy = snap(y + 16, i + 23, tile - 24);
        px(gx, gy, 3, 7, 'rgba(28,92,36,0.75)');
        px(gx + 3, gy + 2, 3, 5, 'rgba(120,200,96,0.75)');
      }
      if (h > 0.82) {
        const fx = snap(x + 10, 71, tile - 20);
        const fy = snap(y + 12, 72, tile - 22);
        px(fx, fy + 4, 2, 6, '#2d6b34');
        px(fx - 2, fy, 6, 5, h > 0.92 ? '#ffe65d' : '#f4a6c1');
        px(fx, fy + 1, 2, 2, '#fff9e9');
      }
      if (h < 0.08) { px(snap(x + 8, 81, tile - 24), snap(y + 8, 82, tile - 24), 6, 4, 'rgba(120,118,104,0.8)'); }
    } else if (biome === 'desert') {
      for (let i = 0; i < 5; i++) px(snap(x + 4, i + 31, tile - 10), snap(y + 4, i + 41, tile - 10), 3, 3, 'rgba(146,108,52,0.65)');
      if (h > 0.93) {
        const cx = snap(x + 18, 91, tile - 36);
        const cy = snap(y + 22, 92, tile - 40);
        px(cx, cy, 5, 13, '#3f8f4c'); px(cx - 6, cy + 3, 4, 3, '#3f8f4c'); px(cx - 6, cy, 3, 6, '#3f8f4c');
        px(cx + 1, cy + 1, 2, 11, '#7cc46a'); px(cx - 1, cy - 3, 3, 3, '#f4a6c1');
      }
    } else if (biome === 'jungle') {
      for (let i = 0; i < 3; i++) {
        const lx = snap(x + 6, i + 51, tile - 22);
        const ly = snap(y + 6, i + 61, tile - 22);
        px(lx, ly, 10, 4, 'rgba(20,74,38,0.8)'); px(lx + 4, ly - 3, 8, 4, 'rgba(46,122,62,0.8)');
        px(lx + 2, ly + 4, 6, 3, 'rgba(84,160,84,0.7)');
      }
    } else if (biome === 'tundra') {
      ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 2;
      const sx = snap(x + 10, 101, tile - 20);
      const sy = snap(y + 10, 102, tile - 20);
      ctx.beginPath(); ctx.moveTo(sx - 4, sy); ctx.lineTo(sx + 5, sy); ctx.moveTo(sx, sy - 4); ctx.lineTo(sx, sy + 5); ctx.stroke();
      for (let i = 0; i < 3; i++) px(snap(x + 8, i + 111, tile - 16), snap(y + 8, i + 121, tile - 16), 8, 3, 'rgba(140,180,200,0.55)');
    } else if (biome === 'ocean') {
      for (let sLine = 0; sLine < 3; sLine++) {
        const baseX = x + 4 + sLine * 18;
        const baseY = y + 10 + sLine * 16 + Math.round(h * 8 / 4) * 4;
        px(baseX, baseY, 10, 3, 'rgba(190,245,250,0.55)');
        px(baseX + 10, baseY + 3, 8, 3, 'rgba(160,225,245,0.45)');
        px(baseX + 18, baseY + 6, 6, 3, 'rgba(210,250,255,0.4)');
      }
      if (h > 0.9) px(snap(x + 8, 131, tile - 16), snap(y + 8, 132, tile - 16), 5, 3, 'rgba(255,255,255,0.65)');
    } else if (biome === 'volcano') {
      for (let i = 0; i < 3; i++) px(snap(x + 4, i + 141, tile - 20), snap(y + 4, i + 151, tile - 20), 12, 5, 'rgba(30,14,10,0.55)');
      const lx = snap(x + 8, 161, tile - 30);
      const ly = snap(y + 12, 162, tile - 26);
      px(lx, ly, 12, 3, '#ff7a3d'); px(lx + 10, ly + 3, 9, 3, '#ff9d3d'); px(lx + 17, ly + 6, 7, 3, '#ffd65d');
    } else if (biome === 'void') {
      for (let i = 0; i < 4; i++) {
        const sx = snap(x + 6, i + 171, tile - 12);
        const sy = snap(y + 6, i + 181, tile - 12);
        px(sx, sy, 3, 3, i % 2 ? '#c76dff' : '#ffffff');
        if (i % 2 === 0) { px(sx - 3, sy + 1, 9, 1, 'rgba(255,255,255,0.5)'); px(sx + 1, sy - 3, 1, 9, 'rgba(255,255,255,0.5)'); }
      }
    } else if (biome === 'crystal') {
      const cx = snap(x + 16, 191, tile - 32);
      const cy = snap(y + 30, 192, tile - 34);
      px(cx, cy, 4, 12, '#5fe8c8'); px(cx + 4, cy + 5, 4, 8, '#2bffa3'); px(cx - 4, cy + 7, 4, 6, '#b8fff2');
      px(cx + 1, cy - 3, 2, 3, '#ffffff');
      if (h > 0.85) px(snap(x + 8, 201, tile - 16), snap(y + 8, 202, tile - 16), 3, 3, '#ffffff');
    } else if (biome === 'sky') {
      for (let i = 0; i < 3; i++) px(snap(x + 6, i + 241, tile - 20), snap(y + 6, i + 251, tile - 20), 8, 3, 'rgba(255,255,255,0.75)');
      if (h > 0.85) { const sx = snap(x + 10, 261, tile - 20); const sy = snap(y + 10, 262, tile - 20); px(sx, sy, 3, 3, '#ffffff'); px(sx - 3, sy + 1, 9, 1, 'rgba(255,255,255,0.7)'); px(sx + 1, sy - 3, 1, 9, 'rgba(255,255,255,0.7)'); }
    } else if (biome === 'nether') {
      const lx = snap(x + 6, 271, tile - 26);
      const ly = snap(y + 10, 272, tile - 22);
      px(lx, ly, 10, 3, '#ff7a3d'); px(lx + 8, ly + 3, 8, 3, '#ff9d3d'); px(lx + 15, ly + 6, 6, 3, '#ffd65d');
      for (let i = 0; i < 3; i++) px(snap(x + 6, i + 281, tile - 12), snap(y + 6, i + 291, tile - 12), 3, 3, 'rgba(255,160,80,0.8)');
    } else {
      // Sewers: moss pixels along the brick mortar and dark crack steps.
      for (let i = 0; i < 4; i++) px(snap(x + 4, i + 211, tile - 12), snap(y + 4, i + 221, tile - 12), 5, 3, 'rgba(96,150,80,0.55)');
      const kx = snap(x + 10, 231, tile - 24);
      const ky = snap(y + 10, 232, tile - 24);
      px(kx, ky, 8, 2, 'rgba(10,14,14,0.7)'); px(kx + 6, ky + 2, 2, 7, 'rgba(10,14,14,0.7)'); px(kx + 8, ky + 9, 7, 2, 'rgba(10,14,14,0.6)');
    }
  }

  function drawDecorations(bounds) {
    for (const decor of worldStatics.decorations) {
      if (!visible(decor.x, decor.y, 12, bounds)) continue;
      const biome = decor.biome;
      ctx.save();
      ctx.translate(decor.x, decor.y);
      ctx.scale(decor.scale, decor.scale);
      if (biome === 'garden') {
        ctx.fillStyle = ['#f4a6c1', '#ffe65d', '#f3f0d0'][decor.variant % 3];
        for (let i = 0; i < 4; i++) { const a = i / 4 * TAU; ctx.beginPath(); ctx.arc(Math.cos(a) * 3, Math.sin(a) * 3, 2.2, 0, TAU); ctx.fill(); }
        ctx.fillStyle = '#f4cf58'; ctx.beginPath(); ctx.arc(0, 0, 1.8, 0, TAU); ctx.fill();
      } else if (biome === 'desert') {
        ctx.fillStyle = decor.variant % 2 ? 'rgba(111,82,42,0.5)' : 'rgba(245,224,160,0.5)';
        ctx.beginPath(); ctx.ellipse(0, 0, 7, 3, decor.phase, 0, TAU); ctx.fill();
      } else if (biome === 'jungle') {
        ctx.fillStyle = decor.variant % 2 ? 'rgba(100,170,88,0.45)' : 'rgba(47,113,58,0.5)';
        ctx.beginPath(); ctx.ellipse(0, 0, 9, 3.5, decor.phase, 0, TAU); ctx.fill();
      } else if (biome === 'ocean') {
        ctx.strokeStyle = 'rgba(190,245,250,0.35)';
        ctx.beginPath(); ctx.arc(0, 0, 4 + decor.variant, 0, TAU); ctx.stroke();
      } else {
        ctx.fillStyle = 'rgba(172,181,184,0.28)';
        ctx.beginPath(); ctx.ellipse(0, 0, 5, 2, decor.phase, 0, TAU); ctx.fill();
      }
      ctx.restore();
    }
  }

  function drawHazards(bounds, time) {
    for (const hazard of worldStatics.hazards) {
      if (!visible(hazard.x, hazard.y, hazard.r, bounds)) continue;
      ctx.save();
      ctx.translate(hazard.x, hazard.y);
      if (hazard.type === 'mud') {
        ctx.fillStyle = 'rgba(70, 48, 28, 0.55)';
        ctx.beginPath();
        for (let i = 0; i <= 18; i++) {
          const a = i / 18 * TAU;
          const wobble = 1 + Math.sin(a * 3 + hazard.phase) * 0.09;
          const x = Math.cos(a) * hazard.r * wobble;
          const y = Math.sin(a) * hazard.r * 0.72 * wobble;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.closePath(); ctx.fill();
        ctx.fillStyle = 'rgba(104, 76, 43, 0.55)';
        for (let i = 0; i < 5; i++) {
          const a = hazard.phase + i * 1.7;
          ctx.beginPath(); ctx.ellipse(Math.cos(a) * hazard.r * 0.45, Math.sin(a) * hazard.r * 0.28, 8 + i, 3, a, 0, TAU); ctx.fill();
        }
      } else if (hazard.type === 'acid') {
        const pulse = 0.88 + Math.sin(time * 2 + hazard.phase) * 0.08;
        ctx.fillStyle = 'rgba(129, 227, 75, 0.38)';
        ctx.beginPath(); ctx.ellipse(0, 0, hazard.r * pulse, hazard.r * 0.7 * pulse, hazard.phase, 0, TAU); ctx.fill();
        ctx.strokeStyle = 'rgba(181, 255, 112, 0.5)'; ctx.lineWidth = 2; ctx.stroke();
        ctx.fillStyle = 'rgba(196, 255, 119, 0.55)';
        for (let i = 0; i < 4; i++) {
          const a = time * 0.8 + hazard.phase + i * 2.1;
          const rr = hazard.r * 0.55;
          ctx.beginPath(); ctx.arc(Math.cos(a) * rr, Math.sin(a) * rr * 0.5, 3 + (i % 2), 0, TAU); ctx.fill();
        }
      } else if (hazard.type === 'current' || hazard.type === 'wind') {
        const isWind = hazard.type === 'wind';
        ctx.rotate(Math.atan2(hazard.dirY, hazard.dirX));
        ctx.fillStyle = isWind ? 'rgba(255, 232, 157, 0.10)' : 'rgba(130, 220, 240, 0.10)';
        ctx.beginPath(); ctx.ellipse(0, 0, hazard.r, hazard.r * 0.6, 0, 0, TAU); ctx.fill();
        ctx.strokeStyle = isWind ? 'rgba(255, 239, 178, 0.35)' : 'rgba(172, 241, 252, 0.35)';
        ctx.lineWidth = 2;
        for (let i = 0; i < 4; i++) {
          const offset = ((time * 45 + i * 36) % (hazard.r * 1.7)) - hazard.r * 0.85;
          ctx.beginPath();
          ctx.moveTo(offset - 18, -hazard.r * 0.28 + i * 17);
          ctx.quadraticCurveTo(offset, -hazard.r * 0.38 + i * 17, offset + 18, -hazard.r * 0.24 + i * 17);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(offset + 18, -hazard.r * 0.24 + i * 17);
          ctx.lineTo(offset + 10, -hazard.r * 0.31 + i * 17);
          ctx.lineTo(offset + 11, -hazard.r * 0.17 + i * 17);
          ctx.closePath();
          ctx.fillStyle = ctx.strokeStyle; ctx.fill();
        }
      } else if (hazard.type === 'quicksand') {
        ctx.fillStyle = 'rgba(176, 143, 78, 0.35)';
        ctx.beginPath(); ctx.ellipse(0, 0, hazard.r, hazard.r * 0.7, 0, 0, TAU); ctx.fill();
        ctx.strokeStyle = 'rgba(223, 195, 130, 0.45)';
        for (let i = 1; i <= 3; i++) {
          ctx.beginPath(); ctx.ellipse(0, 0, hazard.r * (i / 4), hazard.r * 0.7 * (i / 4), time * 0.2, 0, TAU); ctx.stroke();
        }
      } else if (hazard.type === 'ice') {
        ctx.fillStyle = 'rgba(232, 246, 250, 0.5)';
        ctx.beginPath(); ctx.ellipse(0, 0, hazard.r, hazard.r * 0.7, 0, 0, TAU); ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.75)'; ctx.lineWidth = 2;
        for (let i = 0; i < 4; i++) {
          const a = hazard.phase + i * 1.6;
          ctx.beginPath(); ctx.moveTo(-hazard.r * 0.6, Math.sin(a) * hazard.r * 0.3); ctx.lineTo(hazard.r * 0.2, Math.cos(a) * hazard.r * 0.3); ctx.lineTo(hazard.r * 0.7, Math.sin(a) * hazard.r * 0.4); ctx.stroke();
        }
      } else if (hazard.type === 'lava') {
        const pulse = 0.9 + Math.sin(time * 3 + hazard.phase) * 0.1;
        ctx.fillStyle = 'rgba(255, 110, 45, 0.55)';
        ctx.beginPath(); ctx.ellipse(0, 0, hazard.r * pulse, hazard.r * 0.7 * pulse, 0, 0, TAU); ctx.fill();
        ctx.strokeStyle = 'rgba(255, 209, 92, 0.8)'; ctx.lineWidth = 2.5; ctx.stroke();
        ctx.fillStyle = 'rgba(255, 240, 160, 0.8)';
        for (let i = 0; i < 4; i++) { const a = time + hazard.phase + i * 1.8; ctx.beginPath(); ctx.arc(Math.cos(a) * hazard.r * 0.5, Math.sin(a) * hazard.r * 0.35, 2.5, 0, TAU); ctx.fill(); }
      } else if (hazard.type === 'gravity') {
        ctx.strokeStyle = 'rgba(199, 109, 255, 0.6)'; ctx.lineWidth = 2;
        for (let ring = 1; ring <= 3; ring++) {
          ctx.beginPath(); ctx.arc(0, 0, hazard.r * ring / 3.4, time * (ring % 2 ? 1 : -1) + hazard.phase, time * (ring % 2 ? 1 : -1) + hazard.phase + 4.2); ctx.stroke();
        }
        ctx.fillStyle = 'rgba(59, 42, 94, 0.5)';
        ctx.beginPath(); ctx.ellipse(0, 0, hazard.r * 0.55, hazard.r * 0.4, 0, 0, TAU); ctx.fill();
      } else if (hazard.type === 'spikes') {
        ctx.fillStyle = 'rgba(20, 82, 74, 0.4)';
        ctx.beginPath(); ctx.ellipse(0, 0, hazard.r, hazard.r * 0.7, 0, 0, TAU); ctx.fill();
        ctx.fillStyle = '#7ff2d8';
        for (let i = 0; i < 8; i++) {
          const a = hazard.phase + i * 0.9;
          const px = Math.cos(a) * hazard.r * 0.55;
          const py = Math.sin(a) * hazard.r * 0.4;
          polygon(ctx, [[px - 5, py + 6], [px, py - 9], [px + 5, py + 6]]); ctx.fill();
        }
      } else {
        for (let i = 0; i < 6; i++) {
          const a = hazard.phase + i * 1.9;
          const rr = hazard.r * 0.6;
          ctx.fillStyle = i % 2 ? '#f4a6c1' : '#ffe65d';
          ctx.beginPath(); ctx.arc(Math.cos(a) * rr, Math.sin(a) * rr, 3, 0, TAU); ctx.fill();
          ctx.fillStyle = '#4b8c3c';
          ctx.fillRect(Math.cos(a) * rr - 1, Math.sin(a) * rr + 2, 2, 8);
        }
      }
      ctx.restore();
    }
  }

  function drawPortals(bounds, time) {
    const portals = state.portals && state.portals.length ? state.portals : B.PORTALS;
    for (const portal of portals || []) {
      if (!visible(portal.x, portal.y, portal.r + 50, bounds)) continue;
      const color = portal.color || '#7ff2d8';
      ctx.save();
      ctx.translate(portal.x, portal.y);
      const pulse = 1 + Math.sin(time * 3 + portal.x * 0.01) * 0.07;
      const radius = portal.r * 0.44 * pulse;
      // Stone pillars flanking the portal, topped with glowing pixel orbs.
      for (const side of [-1, 1]) {
        const pxPos = side * radius * 1.28;
        ctx.fillStyle = '#3d454c';
        ctx.fillRect(pxPos - 6, -radius * 0.72, 12, radius * 1.5);
        ctx.fillStyle = '#5b666e';
        ctx.fillRect(pxPos - 6, -radius * 0.72, 4, radius * 1.5);
        ctx.fillStyle = '#2b3237';
        ctx.fillRect(pxPos - 9, radius * 0.62, 18, 8);
        ctx.fillRect(pxPos - 9, -radius * 0.82, 18, 7);
        ctx.fillStyle = color;
        ctx.fillRect(pxPos - 4, -radius * 0.98, 8, 8);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(pxPos - 2, -radius * 0.98 - 2, 4, 4);
      }
      ctx.fillStyle = 'rgba(8, 14, 18, 0.72)';
      ctx.beginPath(); ctx.arc(0, 0, radius, 0, TAU); ctx.fill();
      ctx.strokeStyle = color; ctx.lineWidth = 5;
      ctx.beginPath(); ctx.arc(0, 0, radius, 0, TAU); ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(0, 0, radius * 0.78, time * 2, time * 2 + 3.6); ctx.stroke();
      ctx.strokeStyle = hexAlpha(color, 0.75);
      ctx.beginPath(); ctx.arc(0, 0, radius * 0.55, -time * 3 + 1, -time * 3 + 4.4); ctx.stroke();
      ctx.fillStyle = hexAlpha(color, 0.85);
      ctx.beginPath(); ctx.arc(0, 0, radius * 0.16, 0, TAU); ctx.fill();
      for (let i = 0; i < 4; i++) {
        const a = time * 1.7 + i * Math.PI / 2;
        ctx.beginPath(); ctx.arc(Math.cos(a) * radius * 0.72, Math.sin(a) * radius * 0.72, 4, 0, TAU); ctx.fill();
      }
      ctx.restore();
      ctx.save();
      ctx.font = '900 11px "Trebuchet MS", sans-serif';
      ctx.textAlign = 'center';
      const label = portal.label || portal.destBiome;
      const width = ctx.measureText(label).width + 16;
      ctx.fillStyle = 'rgba(10,16,12,0.78)';
      roundedRect(ctx, portal.x - width / 2, portal.y - portal.r - 24, width, 17, 8); ctx.fill();
      ctx.fillStyle = color;
      ctx.fillText(label, portal.x, portal.y - portal.r - 12);
      ctx.restore();
    }
  }

  function drawStaticWorld(bounds) {
    for (const wall of worldStatics.walls) {
      if (!visible(wall.x + wall.w / 2, wall.y + wall.h / 2, Math.max(wall.w, wall.h) / 2, bounds)) continue;
      ctx.save();
      ctx.fillStyle = 'rgba(5, 12, 7, 0.28)';
      roundedRect(ctx, wall.x + 4, wall.y + 5, wall.w, wall.h, 9);
      ctx.fill();
      drawWall(wall);
      ctx.restore();
    }
    for (const circle of worldStatics.circles) {
      if (!visible(circle.x, circle.y, circle.r, bounds)) continue;
      ctx.save();
      if (circle.type === 'tree') {
        ctx.fillStyle = 'rgba(5,12,7,0.28)'; ctx.beginPath(); ctx.ellipse(circle.x + 5, circle.y + 6, circle.r, circle.r * 0.8, 0, 0, TAU); ctx.fill();
        ctx.fillStyle = '#553a24'; ctx.beginPath(); ctx.ellipse(circle.x, circle.y + circle.r * 0.55, circle.r * 0.18, circle.r * 0.5, 0, 0, TAU); ctx.fill();
      }
      drawStaticCircle(circle);
      ctx.restore();
    }
  }

  function drawWall(wall) {
    const x = wall.x, y = wall.y, w = wall.w, h = wall.h;
    ctx.strokeStyle = '#142018';
    ctx.lineWidth = 2;
    if (wall.type === 'hedge') {
      ctx.fillStyle = '#2d6436';
      roundedRect(ctx, x, y, w, h, Math.min(13, h / 2)); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#4d9449';
      roundedRect(ctx, x + 5, y + 4, w - 10, Math.max(5, h * 0.35), 7); ctx.fill();
      ctx.fillStyle = '#75b85e';
      for (let i = 0; i < Math.floor(w / 28); i++) { ctx.beginPath(); ctx.arc(x + 14 + i * 28, y + h * 0.55, 4, 0, TAU); ctx.fill(); }
    } else if (wall.type === 'ruin') {
      ctx.fillStyle = '#b5965c';
      roundedRect(ctx, x, y, w, h, 4); ctx.fill(); ctx.stroke();
      ctx.strokeStyle = 'rgba(90,65,33,0.5)'; ctx.lineWidth = 1.5;
      for (let i = 20; i < w; i += 30) { ctx.beginPath(); ctx.moveTo(x + i, y + 2); ctx.lineTo(x + i - 4, y + h - 2); ctx.stroke(); }
      ctx.fillStyle = 'rgba(255,239,188,0.25)'; ctx.fillRect(x + 3, y + 3, w - 6, Math.max(3, h * 0.18));
    } else if (wall.type === 'thicket') {
      ctx.fillStyle = '#1d5b36';
      roundedRect(ctx, x, y, w, h, 12); ctx.fill(); ctx.stroke();
      for (let i = 0; i < Math.max(3, w / 30); i++) {
        ctx.fillStyle = i % 2 ? '#2f7b43' : '#408d4e';
        ctx.beginPath(); ctx.arc(x + 15 + i * 26, y + h * 0.4 + (i % 3) * 7, 11, 0, TAU); ctx.fill();
      }
    } else if (wall.type === 'coralWall') {
      ctx.fillStyle = '#bb6579';
      roundedRect(ctx, x, y, w, h, 12); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#e69a9d';
      for (let i = 0; i < Math.max(3, w / 26); i++) { ctx.beginPath(); ctx.arc(x + 13 + i * 25, y + h * 0.5, 6, 0, TAU); ctx.fill(); }
      ctx.fillStyle = '#5fd0c7';
      for (let i = 0; i < Math.max(2, w / 50); i++) { ctx.beginPath(); ctx.arc(x + 30 + i * 46, y + h * 0.32, 4, 0, TAU); ctx.fill(); }
    } else if (['iceWall', 'lavaRock', 'voidStone', 'crystalWall'].includes(wall.type)) {
      const palette = {
        iceWall: ['#b8d4dd', '#e8f6fa'], lavaRock: ['#5e2a1e', '#b0522f'],
        voidStone: ['#2e2150', '#6a4db3'], crystalWall: ['#1d7a68', '#7ff2d8']
      }[wall.type];
      ctx.fillStyle = palette[0];
      roundedRect(ctx, x, y, w, h, 6); ctx.fill(); ctx.stroke();
      ctx.fillStyle = palette[1];
      for (let i = 0; i < Math.max(2, w / 34); i++) {
        const px = x + 12 + i * 32;
        polygon(ctx, [[px, y + h * 0.75], [px + 7, y + h * 0.2], [px + 14, y + h * 0.75]]); ctx.fill();
      }
    } else {
      ctx.fillStyle = '#464c50';
      roundedRect(ctx, x, y, w, h, 3); ctx.fill(); ctx.stroke();
      ctx.strokeStyle = 'rgba(14,20,22,0.55)'; ctx.lineWidth = 1.6;
      for (let by = 16; by < h; by += 18) {
        ctx.beginPath(); ctx.moveTo(x + 2, y + by); ctx.lineTo(x + w - 2, y + by); ctx.stroke();
        const offset = (Math.floor(by / 18) % 2) * 20;
        for (let bx = offset; bx < w; bx += 40) { ctx.beginPath(); ctx.moveTo(x + bx, y + by - 18); ctx.lineTo(x + bx, y + by); ctx.stroke(); }
      }
      ctx.fillStyle = 'rgba(110, 150, 90, 0.22)';
      ctx.beginPath(); ctx.ellipse(x + w * 0.3, y + h * 0.4, w * 0.18, h * 0.18, 0.4, 0, TAU); ctx.fill();
    }
  }

  function drawPixelCanopy(circle, palette) {
    const cell = Math.max(4, Math.round(circle.r / 8));
    const seed = Math.round(circle.x) + Math.round(circle.y);
    ctx.save();
    ctx.beginPath(); ctx.arc(circle.x, circle.y, circle.r, 0, TAU); ctx.clip();
    for (let gy = -circle.r; gy < circle.r; gy += cell) {
      for (let gx = -circle.r; gx < circle.r; gx += cell) {
        const h = hash2(Math.round(circle.x / cell) + gx / cell, Math.round(circle.y / cell) + gy / cell, seed % 997);
        if (h < 0.12) continue;
        ctx.fillStyle = (gx < 0 && gy < -circle.r * 0.2) ? palette.light : (h > 0.62 ? palette.mid : palette.dark);
        ctx.fillRect(circle.x + gx, circle.y + gy, cell + 1, cell + 1);
      }
    }
    ctx.restore();
    ctx.strokeStyle = '#142018'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(circle.x, circle.y, circle.r, 0, TAU); ctx.stroke();
  }

  function drawStaticCircle(circle) {
    ctx.strokeStyle = '#142018';
    ctx.lineWidth = 2;
    if (circle.type === 'tree') {
      ctx.fillStyle = '#39794a'; ctx.beginPath(); ctx.arc(circle.x, circle.y, circle.r, 0, TAU); ctx.fill();
      drawPixelCanopy(circle, { dark: '#2e6b3a', mid: '#4d9449', light: '#8fd477' });
    } else if (circle.type === 'cactus') {
      ctx.fillStyle = '#3f8f4c';
      roundedRect(ctx, circle.x - circle.r * 0.3, circle.y - circle.r, circle.r * 0.6, circle.r * 2, circle.r * 0.28); ctx.fill(); ctx.stroke();
      roundedRect(ctx, circle.x - circle.r * 0.9, circle.y - circle.r * 0.35, circle.r * 0.55, circle.r * 0.65, circle.r * 0.24); ctx.fill(); ctx.stroke();
      roundedRect(ctx, circle.x + circle.r * 0.36, circle.y - circle.r * 0.05, circle.r * 0.55, circle.r * 0.65, circle.r * 0.24); ctx.fill(); ctx.stroke();
      ctx.strokeStyle = '#dceb91'; ctx.lineWidth = 1;
      for (let i = -2; i <= 2; i++) { ctx.beginPath(); ctx.moveTo(circle.x, circle.y + i * circle.r * 0.3); ctx.lineTo(circle.x - circle.r * 0.48, circle.y + i * circle.r * 0.3 - 3); ctx.stroke(); }
    } else if (circle.type === 'shrub') {
      ctx.fillStyle = '#3d7a3e'; ctx.beginPath(); ctx.arc(circle.x, circle.y, circle.r, 0, TAU); ctx.fill();
      drawPixelCanopy(circle, { dark: '#356b36', mid: '#5da34e', light: '#9ad67e' });
    } else if (circle.type === 'rock' || ['iceRock', 'obsidian', 'voidRock', 'crystal'].includes(circle.type)) {
      const rockColors = { iceRock: '#9fc3d4', obsidian: '#3a2a33', voidRock: '#4a3873', crystal: '#5fe8c8' };
      ctx.fillStyle = rockColors[circle.type] || '#6b747a';
      const rockPoints = [[circle.x - circle.r, circle.y + circle.r * 0.4], [circle.x - circle.r * 0.55, circle.y - circle.r * 0.7], [circle.x + circle.r * 0.2, circle.y - circle.r], [circle.x + circle.r, circle.y - circle.r * 0.15], [circle.x + circle.r * 0.7, circle.y + circle.r * 0.75], [circle.x - circle.r * 0.4, circle.y + circle.r * 0.9]];
      polygon(ctx, rockPoints); ctx.fill(); ctx.stroke();
      ctx.save();
      polygon(ctx, rockPoints); ctx.clip();
      const cell = Math.max(4, Math.round(circle.r / 7));
      for (let gy = -circle.r; gy < circle.r; gy += cell) {
        for (let gx = -circle.r; gx < circle.r; gx += cell) {
          const h = hash2(Math.round(circle.x / cell) + gx / cell, Math.round(circle.y / cell) + gy / cell, 77);
          if (gx < -circle.r * 0.25 && gy < 0 && h > 0.35) { ctx.fillStyle = 'rgba(255,255,255,0.20)'; ctx.fillRect(circle.x + gx, circle.y + gy, cell, cell); }
          else if (gy > circle.r * 0.35 && h > 0.4) { ctx.fillStyle = 'rgba(0,0,0,0.22)'; ctx.fillRect(circle.x + gx, circle.y + gy, cell, cell); }
        }
      }
      ctx.restore();
      ctx.fillStyle = 'rgba(255,255,255,0.18)'; ctx.beginPath(); ctx.ellipse(circle.x - circle.r * 0.2, circle.y - circle.r * 0.4, circle.r * 0.35, circle.r * 0.15, -0.3, 0, TAU); ctx.fill();
      if (circle.type === 'crystal') {
        ctx.fillStyle = '#d9fff4';
        polygon(ctx, [[circle.x - 3, circle.y + 2], [circle.x, circle.y - circle.r * 0.8], [circle.x + 3, circle.y + 2]]); ctx.fill();
      }
    } else {
      ctx.fillStyle = '#555b5e'; ctx.beginPath(); ctx.arc(circle.x, circle.y, circle.r, 0, TAU); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#767d7f'; ctx.beginPath(); ctx.arc(circle.x - circle.r * 0.25, circle.y - circle.r * 0.25, circle.r * 0.3, 0, TAU); ctx.fill();
    }
  }

  // -------------------------------------------------------------------------
  // 32x32 pixel-art sprites. Vector art is pre-rendered into chunky 32px canvases
  // once, then blitted big with nearest-neighbour scaling for a true pixel look.
  // -------------------------------------------------------------------------
  const SPRITE_SIZE = 32;
  const petalSpriteCache = new Map();
  const mobSpriteCache = new Map();
  const segmentSpriteCache = new Map();
  const playerSpriteCache = new Map();

  function makeSpriteCanvas() {
    const sprite = document.createElement('canvas');
    sprite.width = SPRITE_SIZE;
    sprite.height = SPRITE_SIZE;
    return sprite;
  }

  function petalSprite(petalId, rarityIndex, hpRatio) {
    const bucket = hpRatio === undefined ? 3 : hpRatio > 0.66 ? 3 : hpRatio > 0.33 ? 2 : hpRatio > 0 ? 1 : 0;
    const key = petalId + '|' + rarityIndex + '|' + bucket;
    let sprite = petalSpriteCache.get(key);
    if (sprite) return sprite;
    sprite = makeSpriteCanvas();
    const sctx = sprite.getContext('2d');
    sctx.imageSmoothingEnabled = false;
    drawPetalAt(sctx, SPRITE_SIZE / 2, SPRITE_SIZE / 2, 0, petalId, rarityIndex, 1.05, bucket / 3);
    petalSpriteCache.set(key, sprite);
    return sprite;
  }

  function drawPetalSprite(x, y, angle, petalId, rarityIndex, worldRadius, hpRatio) {
    const sprite = petalSprite(petalId, rarityIndex, hpRatio);
    const size = Math.max(8, worldRadius * 2.3);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle || 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(sprite, -size / 2, -size / 2, size, size);
    ctx.restore();
  }

  function drawPetalSpriteInto(context, x, y, angle, petalId, rarityIndex, worldRadius, hpRatio) {
    const sprite = petalSprite(petalId, rarityIndex, hpRatio);
    const size = Math.max(8, worldRadius * 2.3);
    context.save();
    context.translate(x, y);
    context.rotate(angle || 0);
    context.imageSmoothingEnabled = false;
    context.drawImage(sprite, -size / 2, -size / 2, size, size);
    context.restore();
  }

  function mobSprite(mob, def, frame) {
    const animFrame = frame || 0;
    const key = mob.defId + '|' + (mob.rarity || 0) + '|' + animFrame;
    let sprite = mobSpriteCache.get(key);
    if (sprite) return sprite;
    sprite = makeSpriteCanvas();
    const sctx = sprite.getContext('2d');
    sctx.imageSmoothingEnabled = false;
    sctx.translate(SPRITE_SIZE / 2, SPRITE_SIZE / 2);
    drawMobShape(sctx, def.visual.shape, def.visual, { closed: false, expanded: false, angle: 0 }, 11, animFrame * 0.6);
    mobSpriteCache.set(key, sprite);
    return sprite;
  }

  function segmentSprite(mob, def, isHead) {
    const key = mob.defId + '|' + (mob.rarity || 0) + '|' + (isHead ? 'h' : 'b');
    let sprite = segmentSpriteCache.get(key);
    if (sprite) return sprite;
    sprite = makeSpriteCanvas();
    const sctx = sprite.getContext('2d');
    sctx.imageSmoothingEnabled = false;
    sctx.translate(SPRITE_SIZE / 2, SPRITE_SIZE / 2);
    drawCentipedeSegment(sctx, mob, def, isHead, 9.5);
    segmentSpriteCache.set(key, sprite);
    return sprite;
  }

  function drawFaceOn(context, radius, attacking, defending, hpRatio) {
    const ink = '#172019';
    const eyeY = -2;
    const eyeOffset = radius * 0.33;
    context.strokeStyle = ink;
    context.fillStyle = ink;
    context.lineWidth = 2;
    if (hpRatio < 0.25) {
      context.beginPath(); context.arc(-eyeOffset, eyeY, 4.2, 0, TAU); context.fill();
      context.beginPath(); context.arc(eyeOffset, eyeY, 4.2, 0, TAU); context.fill();
      context.fillStyle = '#fff';
      context.beginPath(); context.arc(-eyeOffset + 1, eyeY - 1, 1.2, 0, TAU); context.fill();
      context.beginPath(); context.arc(eyeOffset + 1, eyeY - 1, 1.2, 0, TAU); context.fill();
      context.fillStyle = ink;
      context.beginPath(); context.ellipse(0, radius * 0.35, 4.2, 5.8, 0, 0, TAU); context.fill();
      context.fillStyle = '#9fe8ff';
      context.beginPath(); context.ellipse(radius * 0.72, -radius * 0.48, 2.8, 4.4, 0.2, 0, TAU); context.fill();
    } else if (attacking) {
      context.beginPath(); context.moveTo(-eyeOffset - 5, eyeY - 5); context.lineTo(-eyeOffset + 4, eyeY - 1); context.lineTo(-eyeOffset - 3, eyeY + 2); context.stroke();
      context.beginPath(); context.moveTo(eyeOffset + 5, eyeY - 5); context.lineTo(eyeOffset - 4, eyeY - 1); context.lineTo(eyeOffset + 3, eyeY + 2); context.stroke();
      context.beginPath(); context.arc(-eyeOffset, eyeY + 2, 3.2, 0, TAU); context.fill();
      context.beginPath(); context.arc(eyeOffset, eyeY + 2, 3.2, 0, TAU); context.fill();
      context.beginPath(); context.moveTo(-5, radius * 0.34); context.quadraticCurveTo(0, radius * 0.24, 5, radius * 0.34); context.stroke();
    } else if (defending) {
      context.beginPath(); context.moveTo(-eyeOffset - 5, eyeY); context.lineTo(-eyeOffset + 4, eyeY + 1); context.moveTo(eyeOffset - 4, eyeY + 1); context.lineTo(eyeOffset + 5, eyeY); context.stroke();
      context.beginPath(); context.moveTo(-4, radius * 0.3); context.lineTo(4, radius * 0.3); context.stroke();
    } else {
      context.beginPath(); context.arc(-eyeOffset, eyeY, 3.2, 0, TAU); context.fill();
      context.beginPath(); context.arc(eyeOffset, eyeY, 3.2, 0, TAU); context.fill();
      context.beginPath(); context.arc(0, radius * 0.18, 5, 0.15, Math.PI - 0.15); context.stroke();
    }
  }

  function playerBodySprite(color, mood) {
    const key = color + '|' + mood;
    let sprite = playerSpriteCache.get(key);
    if (sprite) return sprite;
    sprite = makeSpriteCanvas();
    const sctx = sprite.getContext('2d');
    sctx.imageSmoothingEnabled = false;
    sctx.translate(SPRITE_SIZE / 2, SPRITE_SIZE / 2);
    const radius = 8;
    for (let i = 0; i < 7; i++) {
      const angle = i / 7 * TAU + 0.15;
      sctx.fillStyle = shade(color, i % 2 ? 12 : -8);
      sctx.beginPath(); sctx.arc(Math.cos(angle) * radius * 0.84, Math.sin(angle) * radius * 0.84, radius * 0.35, 0, TAU); sctx.fill();
      sctx.strokeStyle = '#142018'; sctx.lineWidth = 1.4; sctx.stroke();
    }
    sctx.fillStyle = color;
    sctx.beginPath(); sctx.arc(0, 0, radius, 0, TAU); sctx.fill();
    sctx.strokeStyle = '#142018'; sctx.lineWidth = 2.2; sctx.stroke();
    sctx.fillStyle = 'rgba(255,255,255,0.22)';
    sctx.beginPath(); sctx.ellipse(-radius * 0.28, -radius * 0.35, radius * 0.38, radius * 0.18, -0.5, 0, TAU); sctx.fill();
    sctx.save();
    sctx.scale(radius / 17, radius / 17);
    drawFaceOn(sctx, 17, mood === 'attack', mood === 'defense', mood === 'panic' ? 0.1 : 1);
    sctx.restore();
    playerSpriteCache.set(key, sprite);
    return sprite;
  }

  // -------------------------------------------------------------------------
  // Petal art - every petal has its own silhouette and palette
  // -------------------------------------------------------------------------
  function drawPetalAt(context, x, y, angle, petalId, rarityIndex, size, hpRatio) {
    const def = B.PETAL_BY_ID[petalId];
    if (!def) return;
    const visual = def.visual;
    const rarity = B.getRarity(rarityIndex);
    context.save();
    context.translate(x, y);
    context.rotate(angle || 0);
    context.scale(size || 1, size || 1);
    context.lineWidth = 1.25;
    context.strokeStyle = '#142018';
    context.lineJoin = 'round';
    context.lineCap = 'round';
    context.globalAlpha = clamp(0.6 + (hpRatio === undefined ? 1 : hpRatio) * 0.4, 0.4, 1);
    if (rarityIndex >= 3) {
      context.shadowColor = rarity.color;
      context.shadowBlur = 5 + rarityIndex * 2.2;
    }
    const c = visual.color;
    const a = visual.accent;
    const circle = (cx, cy, r) => { context.beginPath(); context.arc(cx, cy, r, 0, TAU); context.fill(); };
    const strokeCircle = (cx, cy, r) => { context.beginPath(); context.arc(cx, cy, r, 0, TAU); context.stroke(); };
    switch (visual.shape) {
      case 'orb':
        context.fillStyle = c; circle(0, 0, 10);
        context.strokeStyle = '#142018'; strokeCircle(0, 0, 10);
        context.fillStyle = a; circle(-2.5, -2.5, 4.5);
        context.fillStyle = 'rgba(255,255,255,0.7)'; circle(-4, -4, 1.8);
        break;
      case 'rock':
        context.fillStyle = c; polygon(context, [[-10, 4], [-7, -8], [1, -11], [9, -4], [10, 6], [2, 10], [-7, 9]]); context.fill(); context.stroke();
        context.strokeStyle = 'rgba(40,35,30,0.55)'; context.beginPath(); context.moveTo(-4, -5); context.lineTo(0, 2); context.lineTo(5, 1); context.stroke();
        break;
      case 'weight':
        context.fillStyle = c; polygon(context, [[-9, -7], [9, -7], [12, 8], [-12, 8]]); context.fill(); context.stroke();
        context.beginPath(); context.arc(0, -8, 5, Math.PI, TAU); context.stroke();
        context.fillStyle = a; context.font = 'bold 9px sans-serif'; context.textAlign = 'center'; context.fillText('H', 0, 5);
        break;
      case 'stinger':
        context.fillStyle = c; polygon(context, [[-4, -8], [4, -8], [1, 13], [0, 16], [-1, 13]]); context.fill(); context.stroke();
        context.fillStyle = a; context.fillRect(-2.5, -8, 5, 6);
        break;
      case 'pincer':
        context.fillStyle = c; context.beginPath(); context.arc(-3, 0, 9, 0.4, Math.PI * 1.55); context.arc(-2, 0, 5, Math.PI * 1.4, 0.5, true); context.closePath(); context.fill(); context.stroke();
        context.beginPath(); context.arc(5, 0, 7, Math.PI * 1.4, Math.PI * 0.55, true); context.arc(4, 0, 3.5, Math.PI * 0.55, Math.PI * 1.4); context.closePath(); context.fill(); context.stroke();
        context.fillStyle = a; circle(-8, 2, 2);
        break;
      case 'bone':
        context.fillStyle = c; roundedRect(context, -8, -3, 16, 6, 3); context.fill(); context.stroke();
        circle(-9, -3, 3.5); circle(-9, 3, 3.5); circle(9, -3, 3.5); circle(9, 3, 3.5);
        context.strokeStyle = a; context.beginPath(); context.moveTo(-5, 0); context.lineTo(5, 0); context.stroke();
        break;
      case 'claw':
        context.fillStyle = c;
        for (let i = -1; i <= 1; i++) { context.beginPath(); context.moveTo(-3, i * 5); context.quadraticCurveTo(7, i * 7, 12, i * 9); context.quadraticCurveTo(4, i * 3 - 1, -3, i * 5 - 2); context.closePath(); context.fill(); context.stroke(); }
        context.fillStyle = a; circle(-5, 0, 4);
        break;
      case 'fang':
        context.fillStyle = c; context.beginPath(); context.moveTo(-7, -7); context.quadraticCurveTo(8, -4, 5, 12); context.quadraticCurveTo(-1, 3, -7, -7); context.closePath(); context.fill(); context.stroke();
        context.fillStyle = a; circle(-3, -3, 3);
        break;
      case 'saw':
        context.fillStyle = c; context.beginPath();
        for (let i = 0; i < 24; i++) { const ang = i / 24 * TAU; const rr = i % 2 ? 7 : 12; const px = Math.cos(ang) * rr; const py = Math.sin(ang) * rr; if (i === 0) context.moveTo(px, py); else context.lineTo(px, py); }
        context.closePath(); context.fill(); context.stroke();
        context.fillStyle = a; circle(0, 0, 3.5);
        break;
      case 'cactus':
        context.fillStyle = c; roundedRect(context, -4, -11, 8, 22, 4); context.fill(); context.stroke();
        roundedRect(context, -10, -5, 6, 4, 2); context.fill(); context.stroke();
        roundedRect(context, -10, -5, 3, 10, 2); context.fill(); context.stroke();
        roundedRect(context, 4, -1, 6, 4, 2); context.fill(); context.stroke();
        context.strokeStyle = a; context.lineWidth = 1;
        for (let i = -3; i <= 4; i += 3) { context.beginPath(); context.moveTo(0, i); context.lineTo(-5, i - 2); context.moveTo(0, i); context.lineTo(5, i - 2); context.stroke(); }
        break;
      case 'pea':
        context.fillStyle = c; circle(-5, 3, 5); circle(4, 4, 5); circle(0, -4, 5);
        context.strokeStyle = '#142018'; strokeCircle(-5, 3, 5); strokeCircle(4, 4, 5); strokeCircle(0, -4, 5);
        context.fillStyle = a; circle(-6, 2, 1.5); circle(3, 3, 1.5); circle(-1, -5, 1.5);
        break;
      case 'pollen':
        context.fillStyle = c; circle(0, 0, 8);
        context.fillStyle = a;
        for (let i = 0; i < 8; i++) { const ang = i / 8 * TAU; circle(Math.cos(ang) * 8, Math.sin(ang) * 8, 2.1); }
        context.fillStyle = 'rgba(255,255,255,0.55)'; circle(-3, -3, 2);
        break;
      case 'dandelion':
        context.strokeStyle = c; context.fillStyle = c;
        for (let i = 0; i < 10; i++) { const ang = i / 10 * TAU; context.beginPath(); context.moveTo(0, 4); context.lineTo(Math.cos(ang) * 10, Math.sin(ang) * 10); context.stroke(); circle(Math.cos(ang) * 10, Math.sin(ang) * 10, 1.4); }
        circle(0, 4, 2.5);
        context.fillStyle = a; context.fillRect(-1, 4, 2, 8);
        break;
      case 'missile':
        context.fillStyle = c; context.beginPath(); context.moveTo(-8, -4); context.lineTo(6, -4); context.lineTo(12, 0); context.lineTo(6, 4); context.lineTo(-8, 4); context.closePath(); context.fill(); context.stroke();
        context.fillStyle = a; polygon(context, [[-7, -4], [-12, -7], [-10, 0], [-12, 7], [-7, 4]]); context.fill();
        context.fillStyle = '#fff07a'; triangleFlame(context, -11, 0);
        break;
      case 'web':
        context.strokeStyle = c; context.lineWidth = 1;
        for (let i = 0; i < 6; i++) { const ang = i / 6 * TAU; context.beginPath(); context.moveTo(0, 0); context.lineTo(Math.cos(ang) * 11, Math.sin(ang) * 11); context.stroke(); }
        for (let r = 3; r <= 9; r += 3) { context.beginPath(); for (let i = 0; i <= 6; i++) { const ang = i / 6 * TAU; const px = Math.cos(ang) * r; const py = Math.sin(ang) * r; if (i === 0) context.moveTo(px, py); else context.lineTo(px, py); } context.stroke(); }
        context.fillStyle = a; circle(0, 0, 1.8);
        break;
      case 'bubble':
        context.fillStyle = 'rgba(184,244,255,0.52)'; circle(0, 0, 9); context.strokeStyle = c; strokeCircle(0, 0, 9);
        context.strokeStyle = 'rgba(255,255,255,0.8)'; context.beginPath(); context.arc(0, 0, 6, Math.PI * 1.1, Math.PI * 1.6); context.stroke();
        context.fillStyle = a; circle(4, -4, 1.8);
        break;
      case 'wing':
        context.fillStyle = c; context.beginPath(); context.moveTo(-10, 3); context.bezierCurveTo(-5, -12, 9, -12, 12, -3); context.bezierCurveTo(6, 1, 5, 5, 2, 11); context.bezierCurveTo(0, 5, -5, 7, -10, 3); context.closePath(); context.fill(); context.stroke();
        context.strokeStyle = a; context.lineWidth = 0.9;
        for (let i = -1; i <= 1; i++) { context.beginPath(); context.moveTo(-4, 2); context.quadraticCurveTo(2, i * 4, 8, i * 3); context.stroke(); }
        break;
      case 'lightning':
        context.fillStyle = c; polygon(context, [[-2, -13], [8, -13], [3, -2], [9, -1], [-4, 14], [0, 3], [-6, 2]]); context.fill(); context.stroke();
        context.fillStyle = a; circle(0, 0, 2);
        break;
      case 'laser':
        context.strokeStyle = c; context.lineWidth = 2.5; context.beginPath(); context.moveTo(-13, 0); context.lineTo(13, 0); context.stroke();
        context.fillStyle = a; polygon(context, [[0, -7], [6, 0], [0, 7], [-6, 0]]); context.fill(); context.stroke();
        context.fillStyle = '#fff'; circle(0, 0, 2);
        break;
      case 'sand':
        context.fillStyle = c;
        for (let i = 0; i < 4; i++) { const ang = i / 4 * TAU; circle(Math.cos(ang) * 7, Math.sin(ang) * 7, 2.6); }
        context.fillStyle = a; circle(0, 0, 1.6);
        break;
      case 'lentil':
        context.fillStyle = c; context.beginPath(); context.ellipse(0, 0, 11, 8, 0, 0, TAU); context.fill(); context.stroke();
        context.fillStyle = a; context.beginPath(); context.ellipse(0, 0, 6.5, 4.5, 0, 0, TAU); context.fill();
        context.strokeStyle = a; context.lineWidth = 1.2;
        context.beginPath(); context.moveTo(-8, 0); context.quadraticCurveTo(0, -3, 8, 0); context.stroke();
        context.fillStyle = 'rgba(255,255,255,0.75)'; circle(-4, -3, 1.8);
        break;
      case 'rose':
        context.fillStyle = c;
        for (let i = 5; i > 0; i--) { context.beginPath(); context.ellipse(0, 0, i * 2.2, i * 1.75, i * 0.5, 0, TAU); context.fill(); context.strokeStyle = i % 2 ? a : '#142018'; context.lineWidth = 0.8; context.stroke(); }
        context.fillStyle = a; circle(0, 0, 2);
        break;
      case 'leaf':
        context.fillStyle = c; context.beginPath(); context.moveTo(-11, 7); context.quadraticCurveTo(-7, -11, 11, -7); context.quadraticCurveTo(7, 8, -11, 7); context.closePath(); context.fill(); context.stroke();
        context.strokeStyle = a; context.beginPath(); context.moveTo(-8, 6); context.quadraticCurveTo(1, 0, 8, -5); context.stroke();
        break;
      case 'dahlia':
        context.fillStyle = c;
        for (let i = 0; i < 8; i++) { const ang = i / 8 * TAU; context.beginPath(); context.ellipse(Math.cos(ang) * 5, Math.sin(ang) * 5, 5.2, 2.6, ang, 0, TAU); context.fill(); context.stroke(); }
        context.fillStyle = a; circle(0, 0, 3.2);
        break;
      case 'shell':
        context.fillStyle = c; context.beginPath(); context.moveTo(-9, 8); context.bezierCurveTo(-12, -7, 6, -13, 11, -1); context.bezierCurveTo(13, 9, -2, 10, -9, 8); context.closePath(); context.fill(); context.stroke();
        context.strokeStyle = a; context.lineWidth = 1;
        for (let i = 1; i < 4; i++) { context.beginPath(); context.arc(1, 1, i * 3, 0.4, Math.PI * 1.4); context.stroke(); }
        break;
      case 'sponge':
        context.fillStyle = c; roundedRect(context, -9, -8, 18, 16, 6); context.fill(); context.stroke();
        context.fillStyle = a;
        for (let i = 0; i < 7; i++) { const px = -5 + (i * 5) % 12; const py = -5 + (i * 7) % 11; circle(px, py, 1.4); }
        break;
      case 'yucca':
        context.fillStyle = c;
        for (let i = 0; i < 7; i++) { const ang = -Math.PI / 2 + (i - 3) * 0.4; context.beginPath(); context.moveTo(0, 5); context.quadraticCurveTo(Math.cos(ang) * 9, Math.sin(ang) * 8, Math.cos(ang) * 14, Math.sin(ang) * 13); context.quadraticCurveTo(Math.cos(ang) * 7, Math.sin(ang) * 2, 0, 5); context.fill(); context.stroke(); }
        context.fillStyle = a; circle(0, 3, 2.3);
        break;
      case 'basil':
        context.fillStyle = c;
        for (let i = 0; i < 3; i++) { const ang = -Math.PI / 2 + (i - 1) * 1.2; context.beginPath(); context.ellipse(Math.cos(ang) * 5, Math.sin(ang) * 5, 6, 3, ang, 0, TAU); context.fill(); context.stroke(); }
        context.strokeStyle = a; context.beginPath(); context.moveTo(0, 8); context.lineTo(0, -6); context.stroke();
        break;
      case 'lotus':
        context.fillStyle = c;
        for (let i = 0; i < 8; i++) { const ang = i / 8 * TAU; context.beginPath(); context.ellipse(Math.cos(ang) * 5, Math.sin(ang) * 5, 5.5, 2.5, ang, 0, TAU); context.fill(); context.stroke(); }
        context.fillStyle = a; for (let i = 0; i < 5; i++) { const ang = i / 5 * TAU; circle(Math.cos(ang) * 2.5, Math.sin(ang) * 2.5, 1.3); }
        break;
      case 'honey':
        context.fillStyle = c; polygon(context, [[0, -10], [9, -5], [9, 5], [0, 10], [-9, 5], [-9, -5]]); context.fill(); context.stroke();
        context.fillStyle = a; polygon(context, [[0, -5], [4.5, -2.5], [4.5, 2.5], [0, 5], [-4.5, 2.5], [-4.5, -2.5]]); context.fill();
        context.fillStyle = 'rgba(255,255,255,0.45)'; circle(-3, -4, 1.5);
        break;
      case 'root':
        context.strokeStyle = c; context.lineWidth = 3; context.beginPath(); context.moveTo(0, -10); context.bezierCurveTo(-2, -2, 4, 3, 1, 12); context.stroke();
        context.lineWidth = 1.8; context.beginPath(); context.moveTo(0, -2); context.lineTo(-8, 5); context.moveTo(2, 2); context.lineTo(9, 7); context.stroke();
        context.fillStyle = a; circle(0, -10, 2);
        break;
      case 'iris':
        context.fillStyle = c;
        for (let i = 0; i < 3; i++) { const ang = i / 3 * TAU - Math.PI / 2; context.beginPath(); context.ellipse(Math.cos(ang) * 4, Math.sin(ang) * 4, 4.8, 7, ang, 0, TAU); context.fill(); context.stroke(); }
        context.fillStyle = a; circle(0, 0, 3);
        break;
      case 'bur':
        context.fillStyle = c; circle(0, 0, 7);
        context.strokeStyle = a; context.lineWidth = 1.3;
        for (let i = 0; i < 12; i++) { const ang = i / 12 * TAU; context.beginPath(); context.moveTo(Math.cos(ang) * 5, Math.sin(ang) * 5); context.lineTo(Math.cos(ang) * 11, Math.sin(ang) * 11); context.stroke(); }
        break;
      case 'salt':
        context.fillStyle = c; polygon(context, [[0, -10], [8, -5], [7, 5], [0, 10], [-7, 5], [-8, -5]]); context.fill(); context.stroke();
        context.strokeStyle = a; context.beginPath(); context.moveTo(0, -10); context.lineTo(0, 2); context.lineTo(7, 5); context.moveTo(0, 2); context.lineTo(-7, 5); context.stroke();
        break;
      case 'powder':
        context.fillStyle = c; roundedRect(context, -7, -5, 14, 15, 5); context.fill(); context.stroke();
        context.strokeStyle = a; context.beginPath(); context.moveTo(2, -7); context.quadraticCurveTo(8, -12, 4, -15); context.stroke();
        context.fillStyle = '#ffd15c'; circle(4, -15, 2);
        context.fillStyle = a; context.font = 'bold 8px sans-serif'; context.textAlign = 'center'; context.fillText('!', 0, 6);
        break;
      case 'uranium':
        context.fillStyle = c; circle(0, 0, 5);
        context.strokeStyle = a; context.lineWidth = 1.2;
        for (let i = 0; i < 3; i++) { context.beginPath(); context.ellipse(0, 0, 11, 4, i / 3 * Math.PI, 0, TAU); context.stroke(); }
        context.fillStyle = 'rgba(255,255,255,0.6)'; circle(-1.5, -1.5, 1.5);
        break;
      case 'coral':
        context.strokeStyle = c; context.lineWidth = 3; context.lineCap = 'round';
        context.beginPath(); context.moveTo(0, 10); context.lineTo(0, 0); context.lineTo(-7, -8); context.moveTo(0, 0); context.lineTo(7, -7); context.moveTo(-3, -1); context.lineTo(-9, 2); context.moveTo(3, -2); context.lineTo(9, 2); context.stroke();
        context.fillStyle = a; circle(-7, -8, 2); circle(7, -7, 2); circle(-9, 2, 1.7); circle(9, 2, 1.7);
        break;
      case 'jelly':
        context.fillStyle = c; context.beginPath(); context.arc(0, -2, 9, Math.PI, 0); context.quadraticCurveTo(7, 5, 0, 4); context.quadraticCurveTo(-7, 5, -9, -2); context.fill(); context.stroke();
        context.strokeStyle = a; for (let i = -1; i <= 1; i++) { context.beginPath(); context.moveTo(i * 4, 4); context.quadraticCurveTo(i * 5 + Math.sin(i) * 3, 9, i * 4 + 2, 13); context.stroke(); }
        break;
      case 'frost':
        context.strokeStyle = c; context.lineWidth = 1.8;
        for (let i = 0; i < 6; i++) { const ang = i / 6 * TAU; context.beginPath(); context.moveTo(0, 0); context.lineTo(Math.cos(ang) * 11, Math.sin(ang) * 11); context.moveTo(Math.cos(ang) * 7, Math.sin(ang) * 7); context.lineTo(Math.cos(ang + 0.5) * 10, Math.sin(ang + 0.5) * 10); context.moveTo(Math.cos(ang) * 7, Math.sin(ang) * 7); context.lineTo(Math.cos(ang - 0.5) * 10, Math.sin(ang - 0.5) * 10); context.stroke(); }
        context.fillStyle = a; circle(0, 0, 2);
        break;
      case 'ember':
        context.fillStyle = c; context.beginPath(); context.moveTo(0, 12); context.bezierCurveTo(-11, 4, -7, -7, -2, -11); context.bezierCurveTo(-3, -3, 4, -2, 4, -8); context.bezierCurveTo(11, 1, 8, 9, 0, 12); context.fill(); context.stroke();
        context.fillStyle = a; context.beginPath(); context.moveTo(0, 9); context.bezierCurveTo(-5, 3, -2, -3, 1, -6); context.bezierCurveTo(6, 1, 4, 7, 0, 9); context.fill();
        break;
      case 'void':
        context.fillStyle = c; circle(0, 0, 10);
        context.strokeStyle = a; context.lineWidth = 1.5; context.beginPath(); context.ellipse(0, 0, 13, 4, -0.4, 0, TAU); context.stroke();
        context.fillStyle = a; circle(3, -2, 2.2);
        break;
      case 'faster':
        context.strokeStyle = c; context.lineWidth = 2.4;
        for (let i = -1; i <= 1; i++) { context.beginPath(); context.moveTo(i * 6 - 3, -7); context.lineTo(i * 6 + 3, 0); context.lineTo(i * 6 - 3, 7); context.stroke(); }
        context.fillStyle = a; circle(9, 0, 2);
        break;
      case 'yinyang':
        context.fillStyle = c; circle(0, 0, 10);
        context.fillStyle = a; context.beginPath(); context.arc(0, 0, 10, -Math.PI / 2, Math.PI / 2); context.arc(0, 5, 5, Math.PI / 2, -Math.PI / 2, true); context.arc(0, -5, 5, Math.PI / 2, -Math.PI / 2); context.fill();
        context.fillStyle = c; circle(0, -5, 1.8); context.fillStyle = a; circle(0, 5, 1.8);
        context.strokeStyle = '#142018'; strokeCircle(0, 0, 10);
        break;
      case 'magnet':
        context.strokeStyle = c; context.lineWidth = 6; context.beginPath(); context.arc(0, 1, 8, Math.PI, TAU); context.stroke();
        context.strokeStyle = '#e8e8f2'; context.lineWidth = 6; context.beginPath(); context.moveTo(-8, 1); context.lineTo(-8, 8); context.moveTo(8, 1); context.lineTo(8, 8); context.stroke();
        context.strokeStyle = '#142018'; context.lineWidth = 1.3; context.beginPath(); context.arc(0, 1, 11, Math.PI, TAU); context.stroke();
        break;
      case 'antennae':
        context.strokeStyle = c; context.lineWidth = 1.8;
        context.beginPath(); context.moveTo(-3, 9); context.quadraticCurveTo(-10, -1, -8, -10); context.moveTo(3, 9); context.quadraticCurveTo(10, -1, 8, -10); context.stroke();
        context.fillStyle = a; circle(-8, -10, 2.3); circle(8, -10, 2.3);
        break;
      case 'egg':
        context.fillStyle = c; context.beginPath(); context.ellipse(0, 0, 8, 11, 0.2, 0, TAU); context.fill(); context.stroke();
        context.fillStyle = a; for (let i = 0; i < 7; i++) circle(Math.cos(i * 2.3) * 4, Math.sin(i * 1.7) * 6, 1.2);
        break;
      case 'antEgg':
        context.fillStyle = c;
        circle(-5, 3, 5); circle(4, 4, 4.4); circle(0, -4, 4.8);
        context.strokeStyle = '#142018'; strokeCircle(-5, 3, 5); strokeCircle(4, 4, 4.4); strokeCircle(0, -4, 4.8);
        context.fillStyle = a; circle(-6, 2, 1.2); circle(3, 3, 1.2); circle(-1, -5, 1.2);
        break;
      case 'stick':
        context.strokeStyle = c; context.lineWidth = 3; context.beginPath(); context.moveTo(-10, 8); context.quadraticCurveTo(-4, -2, 1, 2); context.quadraticCurveTo(6, 6, 11, -8); context.stroke();
        context.strokeStyle = a; context.lineWidth = 1; for (let i = 0; i < 4; i++) { context.beginPath(); context.arc(0, 2, 4 + i * 2.2, -0.8, 1.1); context.stroke(); }
        break;
      case 'card':
        context.fillStyle = c; roundedRect(context, -8, -11, 16, 22, 3); context.fill(); context.stroke();
        context.fillStyle = a; context.beginPath(); context.moveTo(0, -6); context.bezierCurveTo(-7, -2, -4, 4, 0, 7); context.bezierCurveTo(4, 4, 7, -2, 0, -6); context.fill();
        break;
      case 'compass':
        context.fillStyle = c; circle(0, 0, 9);
        context.strokeStyle = '#142018'; strokeCircle(0, 0, 9); strokeCircle(0, 0, 5.5);
        context.fillStyle = a; polygon(context, [[0, -7], [3, 0], [0, 7], [-3, 0]]); context.fill();
        context.fillStyle = '#de1f1f'; polygon(context, [[0, -7], [3, 0], [-3, 0]]); context.fill();
        break;
      case 'starfish':
        context.fillStyle = c; context.beginPath();
        for (let i = 0; i < 10; i++) { const ang = -Math.PI / 2 + i / 10 * TAU; const rr = i % 2 ? 4.6 : 12; const px = Math.cos(ang) * rr; const py = Math.sin(ang) * rr; if (i === 0) context.moveTo(px, py); else context.lineTo(px, py); }
        context.closePath(); context.fill(); context.stroke();
        context.fillStyle = a; circle(0, 0, 2.5);
        break;
      default:
        context.fillStyle = c; circle(0, 0, 9); context.strokeStyle = '#142018'; strokeCircle(0, 0, 9);
        break;
    }
    if (hpRatio !== undefined && hpRatio < 0.45) {
      context.strokeStyle = 'rgba(10,10,10,0.65)';
      context.lineWidth = 0.9;
      context.beginPath(); context.moveTo(-6, -8); context.lineTo(-2, -2); context.lineTo(-5, 3); context.moveTo(5, -5); context.lineTo(2, 2); context.stroke();
    }
    context.restore();
  }

  function triangleFlame(context, x, y) {
    context.beginPath(); context.moveTo(x, y); context.lineTo(x - 5, y - 4); context.lineTo(x - 3, y); context.lineTo(x - 5, y + 4); context.closePath(); context.fill();
  }

  // -------------------------------------------------------------------------
  // Flowers, mobs, summons and world effects
  // -------------------------------------------------------------------------
  function drawPlayerEntity(player, isSelf) {
    if (!player || player.alive === false) return;
    const self = state.self;
    const renderX = isSelf && state.selfRender ? state.selfRender.x : player.x;
    const renderY = isSelf && state.selfRender ? state.selfRender.y : player.y;
    const offsetX = isSelf && self ? renderX - self.x : 0;
    const offsetY = isSelf && self ? renderY - self.y : 0;
    drawPlayerPetals(player, offsetX, offsetY);
    ctx.save();
    const bobPhase = (parseInt(String(player.id).replace(/\D/g, ''), 10) || 0) % 97;
    ctx.translate(renderX, renderY + Math.sin(performance.now() / 420 + bobPhase) * 1.1);
    const radius = isSelf ? B.PLAYER.RADIUS : 20;
    const hpRatio = player.maxHp > 0 ? clamp(player.hp / player.maxHp, 0, 1) : 0;
    const attacking = player.attack;
    const defending = player.defense;
    if (player.squadId) {
      ctx.strokeStyle = 'rgba(100, 180, 255, 0.65)';
      ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.arc(0, 0, radius + 8, 0, TAU); ctx.stroke();
    }
    if ((player.shield || 0) > 0) {
      ctx.strokeStyle = 'rgba(185, 248, 255, 0.8)';
      ctx.lineWidth = 3;
      ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.arc(0, 0, radius + 5, 0, TAU); ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.fillStyle = 'rgba(4,10,6,0.25)';
    ctx.beginPath(); ctx.ellipse(2, radius * 0.78, radius * 0.92, radius * 0.35, 0, 0, TAU); ctx.fill();
    const mood = hpRatio < 0.25 ? 'panic' : attacking ? 'attack' : defending ? 'defense' : 'idle';
    const bodySprite = playerBodySprite(player.color, mood);
    const spriteSize = radius * 4.0;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bodySprite, -spriteSize / 2, -spriteSize / 2, spriteSize, spriteSize);
    ctx.restore();
    drawNameplate(player, renderX, renderY - radius - 20, hpRatio, isSelf);
  }

  function drawPlayerPetals(player, offsetX, offsetY) {
    if (!player.petals) return;
    for (const petal of player.petals) {
      if (!petal || petal.hp <= 0) continue;
      const def = B.PETAL_BY_ID[petal.petalId];
      if (!def) continue;
      const angle = petal.angle || 0;
      const scale = clamp((petal.radius || 12) / 12, 0.65, 2.6);
      if ((petal.grainCount || 1) > 1) {
        for (let i = 0; i < petal.grainCount; i++) {
          const ga = angle + i / petal.grainCount * TAU;
          drawPetalSprite(petal.x + offsetX + Math.cos(ga) * 8, petal.y + offsetY + Math.sin(ga) * 8, ga, petal.petalId, petal.rarity, (petal.radius || 12) * 0.75, petal.hp / Math.max(1, petal.maxHp));
        }
      } else {
        drawPetalSprite(petal.x + offsetX, petal.y + offsetY, angle, petal.petalId, petal.rarity, petal.radius || 12, petal.hp / Math.max(1, petal.maxHp));
      }
    }
  }

  function drawFlowerFace(radius, attacking, defending, hpRatio) {
    const ink = '#172019';
    const eyeY = -2;
    const eyeOffset = radius * 0.33;
    ctx.strokeStyle = ink;
    ctx.fillStyle = ink;
    ctx.lineWidth = 2;
    if (hpRatio < 0.25) {
      ctx.beginPath(); ctx.arc(-eyeOffset, eyeY, 4.2, 0, TAU); ctx.fill();
      ctx.beginPath(); ctx.arc(eyeOffset, eyeY, 4.2, 0, TAU); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(-eyeOffset + 1, eyeY - 1, 1.2, 0, TAU); ctx.fill(); ctx.beginPath(); ctx.arc(eyeOffset + 1, eyeY - 1, 1.2, 0, TAU); ctx.fill();
      ctx.fillStyle = ink; ctx.beginPath(); ctx.ellipse(0, radius * 0.35, 4.2, 5.8, 0, 0, TAU); ctx.fill();
      ctx.fillStyle = '#9fe8ff'; ctx.beginPath(); ctx.ellipse(radius * 0.72, -radius * 0.48, 2.8, 4.4, 0.2, 0, TAU); ctx.fill();
    } else if (attacking) {
      ctx.beginPath(); ctx.moveTo(-eyeOffset - 5, eyeY - 5); ctx.lineTo(-eyeOffset + 4, eyeY - 1); ctx.lineTo(-eyeOffset - 3, eyeY + 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(eyeOffset + 5, eyeY - 5); ctx.lineTo(eyeOffset - 4, eyeY - 1); ctx.lineTo(eyeOffset + 3, eyeY + 2); ctx.stroke();
      ctx.beginPath(); ctx.arc(-eyeOffset, eyeY + 2, 3.2, 0, TAU); ctx.fill();
      ctx.beginPath(); ctx.arc(eyeOffset, eyeY + 2, 3.2, 0, TAU); ctx.fill();
      ctx.beginPath(); ctx.moveTo(-5, radius * 0.34); ctx.quadraticCurveTo(0, radius * 0.24, 5, radius * 0.34); ctx.stroke();
    } else if (defending) {
      ctx.beginPath(); ctx.moveTo(-eyeOffset - 5, eyeY); ctx.lineTo(-eyeOffset + 4, eyeY + 1); ctx.moveTo(eyeOffset - 4, eyeY + 1); ctx.lineTo(eyeOffset + 5, eyeY); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(-4, radius * 0.3); ctx.lineTo(4, radius * 0.3); ctx.stroke();
      ctx.strokeStyle = 'rgba(23,32,25,0.5)'; ctx.beginPath(); ctx.arc(0, 0, radius * 0.7, Math.PI * 1.1, Math.PI * 1.9); ctx.stroke();
    } else {
      ctx.beginPath(); ctx.arc(-eyeOffset, eyeY, 3.2, 0, TAU); ctx.fill();
      ctx.beginPath(); ctx.arc(eyeOffset, eyeY, 3.2, 0, TAU); ctx.fill();
      ctx.beginPath(); ctx.arc(0, radius * 0.18, 5, 0.15, Math.PI - 0.15); ctx.stroke();
    }
  }

  function drawNameplate(player, x, y, hpRatio, isSelf) {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.font = 'bold 11px "Trebuchet MS", sans-serif';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(10,16,12,0.8)';
    const displayName = player.isBot ? player.name + ' [BOT]' : player.name;
    ctx.strokeText(displayName, x, y);
    ctx.fillStyle = isSelf ? '#fff9e9' : player.isBot ? '#9fe8ff' : '#d7e5d8';
    ctx.fillText(displayName, x, y);
    if (!isSelf) {
      const width = 42;
      ctx.fillStyle = 'rgba(10,16,12,0.65)';
      roundedRect(ctx, x - width / 2, y + 5, width, 5, 2.5); ctx.fill();
      ctx.fillStyle = hpRatio > 0.5 ? '#7eef6d' : hpRatio > 0.25 ? '#ffe65d' : '#ff5c5c';
      roundedRect(ctx, x - width / 2, y + 5, width * hpRatio, 5, 2.5); ctx.fill();
      if (player.squadId) {
        ctx.fillStyle = '#72c8ff'; ctx.font = 'bold 8px sans-serif'; ctx.fillText('SQUAD', x, y + 19);
      }
    }
    ctx.restore();
  }

  function shade(hex, amount) {
    const value = String(hex || '#f4a6c1').replace('#', '');
    const num = parseInt(value.length === 3 ? value.split('').map(c => c + c).join('') : value, 16);
    const r = clamp(((num >> 16) & 255) + amount, 0, 255);
    const g = clamp(((num >> 8) & 255) + amount, 0, 255);
    const b = clamp((num & 255) + amount, 0, 255);
    return 'rgb(' + r + ',' + g + ',' + b + ')';
  }

  function drawMobLabel(mob, def, rarity) {
    const radius = mob.radius || 18;
    const nameY = mob.y + radius + 14;
    const rarityY = nameY + (mob.boss ? 13 : 11);
    ctx.save();
    ctx.textAlign = 'center';
    ctx.font = '900 ' + (mob.boss ? 12 : 10) + 'px "Trebuchet MS", sans-serif';
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = 'rgba(8,12,9,0.88)';
    ctx.strokeText(def.name, mob.x, nameY);
    ctx.fillStyle = '#fff9e9';
    ctx.fillText(def.name, mob.x, nameY);
    const rarityLabel = rarity.name.toUpperCase();
    ctx.font = '900 ' + (mob.boss ? 10 : 9) + 'px "Trebuchet MS", sans-serif';
    ctx.lineWidth = 3;
    ctx.strokeText(rarityLabel, mob.x, rarityY);
    ctx.fillStyle = rarity.color;
    ctx.fillText(rarityLabel, mob.x, rarityY);
    const textWidth = ctx.measureText(rarityLabel).width;
    ctx.fillStyle = rarity.color;
    ctx.fillRect(mob.x - textWidth / 2, rarityY + 3, textWidth, 2);
    ctx.restore();
  }

  function drawMobEntity(mob, time) {
    const def = B.MOB_BY_ID[mob.defId];
    if (!def) return;
    const rarity = B.getRarity(mob.rarity || 0);
    ctx.save();
    if (mob.rarity >= 3) { ctx.shadowColor = rarity.color; ctx.shadowBlur = 6 + mob.rarity * 2; }
    if (mob.boss) {
      const pulse = 0.5 + Math.sin(time * 3 + mob.x * 0.01) * 0.2;
      ctx.strokeStyle = hexAlpha(rarity.color, 0.35 + pulse * 0.25);
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(mob.x, mob.y, (mob.radius || 30) + 11, 0, TAU); ctx.stroke();
      ctx.strokeStyle = hexAlpha(rarity.color, 0.2);
      ctx.beginPath(); ctx.arc(mob.x, mob.y, (mob.radius || 30) + 19, 0, TAU); ctx.stroke();
    }
    // Animation state: hover-bob for flyers, stride-hop for walkers, per-mob phase.
    const numericId = parseInt(String(mob.id).replace(/\D/g, ''), 10) || 0;
    const phase = (numericId % 97) / 97 * Math.PI * 2;
    const mobSpeed = Math.hypot(mob.vx || 0, mob.vy || 0);
    const isMoving = mobSpeed > 18;
    const flyShape = ['bee', 'wasp', 'hornet', 'fly', 'moth', 'firefly', 'mosquito'].includes(def.visual.shape);
    const stride = Math.sin(time * 9 + phase * 7);
    const bobY = flyShape ? Math.sin(time * 11 + phase * 9) * 3
      : isMoving ? -Math.abs(stride) * 2
      : Math.sin(time * 2 + phase) * 0.7;
    const shadowScale = flyShape ? 0.85 : (isMoving ? 1 - Math.abs(stride) * 0.08 : 1);
    // Soft blob shadow + rarity-coloured ground ring under every creature.
    {
      const groundR = (mob.radius || 18) * (mob.segments ? 0.62 : 0.95) * shadowScale;
      ctx.fillStyle = 'rgba(5,10,6,0.30)';
      ctx.beginPath(); ctx.ellipse(mob.x + 2, mob.y + groundR * 0.82, groundR, groundR * 0.36, 0, 0, TAU); ctx.fill();
      ctx.strokeStyle = hexAlpha(rarity.color, mob.boss ? 0.95 : 0.6);
      ctx.lineWidth = mob.boss ? 3 : 2;
      ctx.beginPath(); ctx.ellipse(mob.x, mob.y + groundR * 0.72, groundR, groundR * 0.34, 0, 0, TAU); ctx.stroke();
    }
    if (mob.segments && mob.segments.length) {
      for (let i = mob.segments.length - 1; i >= 0; i--) {
        const segment = mob.segments[i];
        const sprite = segmentSprite(mob, def, i === 0);
        const segR = mob.radius * 0.62;
        const size = segR * 3.4;
        const wave = Math.sin(time * 9 - i * 0.9 + phase * 5) * 2.6;
        ctx.save();
        ctx.translate(segment.x - Math.sin(segment.angle || 0) * wave, segment.y + Math.cos(segment.angle || 0) * wave);
        ctx.rotate(segment.angle || 0);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(sprite, -size / 2, -size / 2, size, size);
        ctx.restore();
      }
    } else {
      const frame = Math.floor(time * 5 + numericId) % 2;
      const sprite = mobSprite(mob, def, frame);
      const size = Math.max(14, (mob.radius || 20) * 2.95);
      const mobR = mob.radius || 20;
      ctx.save();
      ctx.translate(mob.x, mob.y + bobY);
      const baseRot = ['rat', 'leech', 'silverfish', 'mosquito', 'locust', 'fly'].includes(def.visual.shape) ? (mob.angle || 0) : 0;
      const tilt = flyShape ? Math.sin(time * 17 + phase * 9) * 0.07 : (isMoving ? stride * 0.055 : Math.sin(time * 2 + phase) * 0.02);
      ctx.rotate(baseRot + tilt);
      if (['slime', 'jellyfish', 'starfish'].includes(def.visual.shape)) {
        const sq = Math.sin(time * 8 + phase * 7) * (isMoving ? 0.13 : 0.05);
        ctx.scale(1 + sq, 1 - sq);
      }
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(sprite, -size / 2, -size / 2, size, size);
      if (flyShape) {
        for (const side of [-1, 1]) {
          ctx.save();
          ctx.translate(-mobR * 0.1, side * mobR * 0.55);
          ctx.rotate(side * (0.5 + Math.sin(time * 28 + phase * 9) * 0.45));
          ctx.fillStyle = 'rgba(220,245,255,0.42)';
          ctx.strokeStyle = 'rgba(20,32,24,0.35)';
          ctx.lineWidth = 1;
          ctx.beginPath(); ctx.ellipse(0, 0, mobR * 0.55, mobR * 0.18, 0, 0, TAU); ctx.fill(); ctx.stroke();
          ctx.restore();
        }
      }
      ctx.restore();
      // Dynamic states that a static sprite cannot show.
      if (def.visual.shape === 'pufferfish' && mob.expanded) {
        ctx.save();
        ctx.translate(mob.x, mob.y);
        ctx.strokeStyle = '#e8c95c'; ctx.lineWidth = 2;
        for (let i = 0; i < 10; i++) {
          const a = i / 10 * TAU + time;
          ctx.beginPath(); ctx.moveTo(Math.cos(a) * mob.radius, Math.sin(a) * mob.radius); ctx.lineTo(Math.cos(a) * mob.radius * 1.35, Math.sin(a) * mob.radius * 1.35); ctx.stroke();
        }
        ctx.restore();
      }
      if (def.visual.shape === 'clam' && mob.closed) {
        ctx.save();
        ctx.translate(mob.x, mob.y);
        ctx.fillStyle = '#8f8a90';
        ctx.beginPath(); ctx.ellipse(0, 0, mob.radius * 0.9, mob.radius * 0.55, 0, 0, TAU); ctx.fill();
        ctx.strokeStyle = '#142018'; ctx.stroke();
        ctx.restore();
      }
    }
    ctx.restore();
    if (mob.boss || mob.hp < mob.maxHp || mob.rarity >= 3) {
      drawEntityHealthBar(mob.x, mob.y - (mob.radius || 20) - 15, clamp((mob.radius || 20) * 1.6, 42, 110), mob.hp, mob.maxHp, rarity.color, mob.boss);
    }
    drawMobLabel(mob, def, rarity);
  }

  function hexAlpha(hex, alpha) {
    const value = String(hex || '#ffffff').replace('#', '');
    const num = parseInt(value.length === 3 ? value.split('').map(c => c + c).join('') : value, 16);
    return 'rgba(' + ((num >> 16) & 255) + ',' + ((num >> 8) & 255) + ',' + (num & 255) + ',' + alpha + ')';
  }

  function drawEntityHealthBar(x, y, width, hp, maxHp, color, boss) {
    const ratio = maxHp > 0 ? clamp(hp / maxHp, 0, 1) : 0;
    ctx.save();
    ctx.fillStyle = 'rgba(8,12,9,0.72)';
    roundedRect(ctx, x - width / 2 - 1, y - 1, width + 2, boss ? 7 : 5, 2.5); ctx.fill();
    ctx.fillStyle = color || '#7eef6d';
    roundedRect(ctx, x - width / 2, y, width * ratio, boss ? 5 : 3, 1.5); ctx.fill();
    ctx.restore();
  }

  function drawCentipedeSegment(context, mob, def, isHead, radius) {
    const v = def.visual;
    context.strokeStyle = '#142018';
    context.lineWidth = 1.5;
    context.strokeStyle = 'rgba(20,32,24,0.45)';
    for (let side = -1; side <= 1; side += 2) {
      for (let leg = -1; leg <= 1; leg++) {
        context.beginPath();
        context.moveTo(leg * radius * 0.35, side * radius * 0.3);
        context.lineTo(leg * radius * 0.6 + side * radius * 0.5, side * radius * 0.85);
        context.stroke();
      }
    }
    context.fillStyle = v.color;
    context.beginPath(); context.ellipse(0, 0, radius, radius * 0.78, 0, 0, TAU); context.fill(); context.strokeStyle = '#142018'; context.stroke();
    context.fillStyle = v.accent;
    context.beginPath(); context.ellipse(-radius * 0.2, -radius * 0.2, radius * 0.45, radius * 0.3, 0.2, 0, TAU); context.fill();
    if (isHead) {
      context.fillStyle = '#f6f1da';
      context.beginPath(); context.arc(radius * 0.35, -radius * 0.18, radius * 0.19, 0, TAU); context.fill();
      context.beginPath(); context.arc(radius * 0.35, radius * 0.18, radius * 0.19, 0, TAU); context.fill();
      context.fillStyle = '#142018';
      context.beginPath(); context.arc(radius * 0.42, -radius * 0.18, radius * 0.08, 0, TAU); context.fill();
      context.beginPath(); context.arc(radius * 0.42, radius * 0.18, radius * 0.08, 0, TAU); context.fill();
      context.strokeStyle = '#142018'; context.lineWidth = 1.5;
      context.beginPath(); context.moveTo(radius * 0.7, -radius * 0.3); context.quadraticCurveTo(radius * 1.35, -radius * 0.7, radius * 1.2, -radius * 0.15); context.stroke();
      context.beginPath(); context.moveTo(radius * 0.7, radius * 0.3); context.quadraticCurveTo(radius * 1.35, radius * 0.7, radius * 1.2, radius * 0.15); context.stroke();
    }
  }

  function drawMobShape(context, shape, visual, mob, r, time) {
    const c = visual.color;
    const a = visual.accent;
    const ink = '#142018';
    context.lineWidth = 1.6;
    context.strokeStyle = ink;
    context.lineJoin = 'round';
    context.lineCap = 'round';
    const circle = (x, y, radius) => { context.beginPath(); context.arc(x, y, radius, 0, TAU); context.fill(); };
    const ellipse = (x, y, rx, ry, rot) => { context.beginPath(); context.ellipse(x, y, rx, ry, rot || 0, 0, TAU); context.fill(); };
    const legs = (count, length, spread) => {
      context.strokeStyle = ink; context.lineWidth = 1.3;
      for (let side = -1; side <= 1; side += 2) for (let i = 0; i < count; i++) {
        const y = -spread + i * (spread * 2 / Math.max(1, count - 1));
        context.beginPath(); context.moveTo(0, y * 0.45); context.lineTo(-length * 0.65, y + side * length * 0.45); context.stroke();
      }
    };
    switch (shape) {
      case 'ladybug':
        context.fillStyle = 'rgba(10,15,12,0.25)'; ellipse(3, r * 0.6, r * 0.8, r * 0.3, 0);
        context.fillStyle = c; ellipse(0, 0, r * 0.85, r * 0.68, 0);
        context.strokeStyle = ink; context.beginPath(); context.ellipse(0, 0, r * 0.85, r * 0.68, 0, 0, TAU); context.stroke();
        context.fillStyle = a; circle(r * 0.68, 0, r * 0.34);
        context.beginPath(); context.moveTo(0, -r * 0.6); context.lineTo(0, r * 0.6); context.stroke();
        for (let i = 0; i < 5; i++) { context.fillStyle = a; circle(Math.cos(i * 2.2) * r * 0.38 - r * 0.1, Math.sin(i * 2.2) * r * 0.35, r * 0.13); }
        context.strokeStyle = ink; context.beginPath(); context.moveTo(r * 0.8, -r * 0.2); context.lineTo(r * 1.15, -r * 0.5); context.moveTo(r * 0.8, r * 0.2); context.lineTo(r * 1.15, r * 0.5); context.stroke();
        if (visual.glow) { context.fillStyle = 'rgba(255,236,140,0.32)'; circle(-r * 0.2, -r * 0.1, r * 0.95); }
        break;
      case 'bee': case 'wasp': case 'hornet':
        context.fillStyle = 'rgba(220,245,255,0.42)';
        ellipse(-r * 0.2, -r * 0.7, r * 0.55, r * 0.23, -0.5);
        ellipse(-r * 0.2, r * 0.7, r * 0.55, r * 0.23, 0.5);
        context.fillStyle = c; ellipse(0, 0, r * 0.9, r * 0.48, 0);
        context.strokeStyle = ink; context.beginPath(); context.ellipse(0, 0, r * 0.9, r * 0.48, 0, 0, TAU); context.stroke();
        context.save(); context.beginPath(); context.ellipse(0, 0, r * 0.88, r * 0.46, 0, 0, TAU); context.clip();
        context.fillStyle = a; for (let i = -2; i <= 2; i++) context.fillRect(i * r * 0.32 - r * 0.08, -r * 0.5, r * 0.16, r);
        context.restore();
        context.fillStyle = a; circle(r * 0.72, 0, r * 0.3);
        context.fillStyle = c; polygon(context, [[r * 0.9, 0], [r * 1.35, -r * 0.2], [r * 1.35, r * 0.2]]); context.fill(); context.stroke();
        context.fillStyle = '#fff'; circle(r * 0.67, -r * 0.1, r * 0.12); circle(r * 0.67, r * 0.1, r * 0.12);
        context.fillStyle = ink; circle(r * 0.7, -r * 0.1, r * 0.06); circle(r * 0.7, r * 0.1, r * 0.06);
        break;
      case 'centipede':
        context.fillStyle = c;
        for (let i = -4; i <= 2; i++) {
          const px = i * r * 0.22;
          const py = Math.sin(i * 1.2 + time * 4) * r * 0.1;
          circle(px, py, r * (0.3 - Math.abs(i) * 0.02));
        }
        context.strokeStyle = ink; context.lineWidth = 1.2;
        for (let side = -1; side <= 1; side += 2) for (let i = -3; i <= 1; i++) {
          context.beginPath(); context.moveTo(i * r * 0.22, side * r * 0.18); context.lineTo(i * r * 0.22 - r * 0.1, side * r * 0.5); context.stroke();
        }
        context.fillStyle = '#f6f1da'; circle(r * 0.48, -r * 0.12, r * 0.12); circle(r * 0.48, r * 0.12, r * 0.12);
        context.fillStyle = ink; circle(r * 0.52, -r * 0.12, r * 0.055); circle(r * 0.52, r * 0.12, r * 0.055);
        context.strokeStyle = a; context.beginPath(); context.moveTo(r * 0.58, -r * 0.16); context.quadraticCurveTo(r * 1.0, -r * 0.5, r * 1.15, -r * 0.2); context.moveTo(r * 0.58, r * 0.16); context.quadraticCurveTo(r * 1.0, r * 0.5, r * 1.15, r * 0.2); context.stroke();
        break;
      case 'ant': case 'queenAnt':        context.fillStyle = c;
        ellipse(-r * 0.55, 0, r * 0.45, r * 0.33, 0);
        ellipse(0, 0, r * 0.3, r * 0.26, 0);
        ellipse(r * 0.52, 0, r * 0.34, r * 0.3, 0);
        context.strokeStyle = ink;
        for (const item of [[-r * 0.55, r * 0.45, r * 0.33], [0, r * 0.3, r * 0.26], [r * 0.52, r * 0.34, r * 0.3]]) { context.beginPath(); context.ellipse(item[0], 0, item[1], item[2], 0, 0, TAU); context.stroke(); }
        context.lineWidth = 1.2;
        for (let side = -1; side <= 1; side += 2) for (let i = 0; i < 3; i++) { context.beginPath(); context.moveTo(-r * 0.2 + i * r * 0.2, side * r * 0.2); context.lineTo(-r * 0.4 + i * r * 0.25, side * r * 0.75); context.stroke(); }
        context.beginPath(); context.moveTo(r * 0.7, -r * 0.12); context.quadraticCurveTo(r * 1.1, -r * 0.5, r * 1.25, -r * 0.3); context.moveTo(r * 0.7, r * 0.12); context.quadraticCurveTo(r * 1.1, r * 0.5, r * 1.25, r * 0.3); context.stroke();
        context.fillStyle = '#fff'; circle(r * 0.6, -r * 0.1, r * 0.1); circle(r * 0.6, r * 0.1, r * 0.1); context.fillStyle = ink; circle(r * 0.64, -r * 0.1, r * 0.05); circle(r * 0.64, r * 0.1, r * 0.05);
        if (shape === 'queenAnt') { context.fillStyle = '#ffe65d'; polygon(context, [[r * 0.25, -r * 0.45], [r * 0.15, -r * 0.8], [r * 0.45, -r * 0.68], [r * 0.75, -r * 0.8], [r * 0.65, -r * 0.45]]); context.fill(); context.stroke(); }
        break;
      case 'beetle': case 'scarab': case 'goliath': case 'helBeetle':
        context.fillStyle = c; ellipse(0, 0, r * 0.9, r * 0.65, 0);
        context.strokeStyle = ink; context.beginPath(); context.ellipse(0, 0, r * 0.9, r * 0.65, 0, 0, TAU); context.stroke();
        context.beginPath(); context.moveTo(0, -r * 0.62); context.lineTo(0, r * 0.62); context.stroke();
        context.fillStyle = a; circle(r * 0.72, 0, r * 0.32);
        context.strokeStyle = ink; context.lineWidth = 1.5;
        for (let side = -1; side <= 1; side += 2) for (let i = 0; i < 3; i++) { context.beginPath(); context.moveTo(-r * 0.3 + i * r * 0.3, side * r * 0.4); context.lineTo(-r * 0.45 + i * r * 0.35, side * r * 0.8); context.stroke(); }
        if (shape === 'goliath' || shape === 'helBeetle') {
          context.fillStyle = a; context.beginPath(); context.moveTo(r * 0.7, -r * 0.18); context.quadraticCurveTo(r * 1.35, -r * 0.55, r * 1.15, r * 0.1); context.quadraticCurveTo(r * 0.95, r * 0.15, r * 0.7, r * 0.1); context.fill(); context.stroke();
        }
        if (shape === 'helBeetle') {
          context.fillStyle = '#c14a37'; polygon(context, [[-r * 0.45, -r * 0.3], [-r * 0.15, -r * 0.5], [-r * 0.05, -r * 0.15], [-r * 0.35, 0]]); context.fill();
        }
        break;
      case 'boulder':
        context.fillStyle = c; polygon(context, [[-r, r * 0.4], [-r * 0.8, -r * 0.65], [-r * 0.15, -r], [r * 0.7, -r * 0.65], [r, r * 0.25], [r * 0.4, r * 0.85], [-r * 0.45, r * 0.9]]); context.fill(); context.stroke();
        context.strokeStyle = a; context.lineWidth = 1.4; context.beginPath(); context.moveTo(-r * 0.5, -r * 0.1); context.lineTo(-r * 0.15, r * 0.2); context.lineTo(r * 0.2, r * 0.05); context.stroke();
        break;
      case 'plant':
        context.strokeStyle = '#397336'; context.lineWidth = 3; context.beginPath(); context.moveTo(0, r * 0.9); context.quadraticCurveTo(-r * 0.2, r * 0.1, 0, -r * 0.3); context.stroke();
        context.fillStyle = '#5d9d4b'; ellipse(-r * 0.3, r * 0.3, r * 0.3, r * 0.12, -0.4);
        context.fillStyle = c;
        for (let i = 0; i < 10; i++) { const ang = i / 10 * TAU; ellipse(Math.cos(ang) * r * 0.42, -r * 0.4 + Math.sin(ang) * r * 0.42, r * 0.3, r * 0.12, ang); }
        context.fillStyle = a; circle(0, -r * 0.4, r * 0.22);
        break;
      case 'scorpion':
        context.fillStyle = c; ellipse(0, 0, r * 0.55, r * 0.35, 0);
        context.strokeStyle = ink; context.beginPath(); context.ellipse(0, 0, r * 0.55, r * 0.35, 0, 0, TAU); context.stroke();
        context.fillStyle = c; ellipse(-r * 0.75, 0, r * 0.3, r * 0.23, 0);
        context.strokeStyle = c; context.lineWidth = r * 0.18;
        context.beginPath(); context.moveTo(r * 0.4, 0); context.quadraticCurveTo(r * 1.2, -r * 0.2, r * 0.9, -r * 0.9); context.stroke();
        context.fillStyle = a; circle(r * 0.9, -r * 0.95, r * 0.12);
        context.fillStyle = c; ellipse(r * 0.45, -r * 0.55, r * 0.2, r * 0.12, -0.4); ellipse(r * 0.45, r * 0.55, r * 0.2, r * 0.12, 0.4);
        context.strokeStyle = ink; context.lineWidth = 1.4;
        for (let side = -1; side <= 1; side += 2) for (let i = 0; i < 3; i++) { context.beginPath(); context.moveTo(-r * 0.2 + i * r * 0.25, side * r * 0.2); context.lineTo(-r * 0.35 + i * r * 0.3, side * r * 0.6); context.stroke(); }
        break;
      case 'cactus':
        context.fillStyle = c; roundedRect(context, -r * 0.35, -r, r * 0.7, r * 2, r * 0.3); context.fill(); context.stroke();
        roundedRect(context, -r * 0.95, -r * 0.35, r * 0.5, r * 0.7, r * 0.25); context.fill(); context.stroke();
        roundedRect(context, r * 0.4, -r * 0.05, r * 0.5, r * 0.7, r * 0.25); context.fill(); context.stroke();
        context.strokeStyle = a; context.lineWidth = 1;
        for (let i = -3; i <= 3; i++) { context.beginPath(); context.moveTo(0, i * r * 0.24); context.lineTo(-r * 0.55, i * r * 0.24 - 2); context.moveTo(0, i * r * 0.24); context.lineTo(r * 0.55, i * r * 0.24 - 2); context.stroke(); }
        break;
      case 'tornado':
        context.strokeStyle = hexAlpha(c, 0.8); context.lineWidth = 2;
        for (let i = 0; i < 7; i++) {
          const y = -r + i * (r * 2 / 6);
          const width = r * (1.05 - Math.abs(y) / (r * 2.8)) + Math.sin(time * 4 + i) * 4;
          context.beginPath(); context.ellipse(Math.sin(time * 3 + i) * 5, y, width, r * 0.16, 0.1, 0, Math.PI * 1.3); context.stroke();
        }
        context.fillStyle = hexAlpha(a, 0.2); ellipse(0, 0, r * 0.85, r * 1.0, 0);
        break;
      case 'tumbleweed':
        context.strokeStyle = c; context.lineWidth = 2;
        for (let i = 0; i < 7; i++) { context.beginPath(); context.arc(0, 0, r * (0.3 + i * 0.1), i * 0.7, i * 0.7 + Math.PI * 1.1); context.stroke(); }
        context.strokeStyle = ink; context.lineWidth = 1; context.beginPath(); context.arc(0, 0, r, 0, TAU); context.stroke();
        break;
      case 'locust':
        context.fillStyle = c; ellipse(0, 0, r * 0.85, r * 0.38, 0);
        context.strokeStyle = ink; context.beginPath(); context.ellipse(0, 0, r * 0.85, r * 0.38, 0, 0, TAU); context.stroke();
        context.fillStyle = 'rgba(220,240,190,0.45)'; ellipse(-r * 0.1, -r * 0.35, r * 0.55, r * 0.18, -0.3);
        context.strokeStyle = ink; context.lineWidth = 1.3; for (let i = -1; i <= 1; i++) { context.beginPath(); context.moveTo(i * r * 0.35, r * 0.2); context.lineTo(i * r * 0.55 - r * 0.2, r * 0.95); context.stroke(); }
        context.fillStyle = a; circle(r * 0.82, 0, r * 0.2);
        break;
      case 'mantis':
        context.fillStyle = c; ellipse(0, r * 0.1, r * 0.8, r * 0.35, -0.15);
        context.strokeStyle = ink; context.beginPath(); context.ellipse(0, r * 0.1, r * 0.8, r * 0.35, -0.15, 0, TAU); context.stroke();
        context.fillStyle = c; ellipse(r * 0.8, -r * 0.12, r * 0.28, r * 0.22, 0);
        context.strokeStyle = ink; context.lineWidth = 2; context.beginPath(); context.moveTo(r * 0.45, r * 0.1); context.lineTo(r * 0.05, -r * 0.65); context.lineTo(-r * 0.28, -r * 0.92); context.moveTo(r * 0.2, -r * 0.57); context.lineTo(-r * 0.05, -r * 0.3); context.stroke();
        context.lineWidth = 1.2; for (let i = 0; i < 3; i++) { context.beginPath(); context.moveTo(-r * 0.2 + i * r * 0.25, r * 0.3); context.lineTo(-r * 0.35 + i * r * 0.25, r * 0.8); context.stroke(); }
        break;
      case 'leafbug':
        context.fillStyle = c; context.beginPath(); context.moveTo(-r, r * 0.2); context.quadraticCurveTo(0, -r, r, 0); context.quadraticCurveTo(0, r, -r, r * 0.2); context.closePath(); context.fill(); context.stroke();
        context.strokeStyle = a; context.beginPath(); context.moveTo(-r * 0.8, r * 0.1); context.quadraticCurveTo(0, 0, r * 0.8, -r * 0.05); context.stroke();
        context.fillStyle = ink; circle(r * 0.55, -r * 0.12, r * 0.08); circle(r * 0.55, r * 0.12, r * 0.08);
        break;
      case 'bush':
        context.fillStyle = c;
        circle(-r * 0.45, r * 0.2, r * 0.55); circle(r * 0.1, -r * 0.2, r * 0.65); circle(r * 0.55, r * 0.2, r * 0.48); circle(0, r * 0.4, r * 0.5);
        context.fillStyle = a; for (let i = 0; i < 6; i++) circle(Math.cos(i * 2.4) * r * 0.55, Math.sin(i * 1.9) * r * 0.45, r * 0.1);
        break;
      case 'firefly':
        context.fillStyle = c; ellipse(0, 0, r * 0.6, r * 0.3, 0);
        context.fillStyle = a; circle(-r * 0.65, 0, r * 0.3);
        context.fillStyle = 'rgba(180,255,140,0.22)'; circle(-r * 0.65, 0, r * 0.85);
        context.fillStyle = 'rgba(230,255,255,0.4)'; ellipse(0, -r * 0.32, r * 0.4, r * 0.12, -0.3);
        context.strokeStyle = ink; context.lineWidth = 1; context.beginPath(); context.moveTo(r * 0.45, -r * 0.15); context.lineTo(r * 0.85, -r * 0.4); context.moveTo(r * 0.45, r * 0.15); context.lineTo(r * 0.85, r * 0.4); context.stroke();
        break;
      case 'termite':
        context.fillStyle = c; ellipse(-r * 0.3, 0, r * 0.42, r * 0.28, 0); ellipse(r * 0.35, 0, r * 0.45, r * 0.32, 0);
        context.strokeStyle = ink; context.lineWidth = 1.2;
        for (let side = -1; side <= 1; side += 2) for (let i = 0; i < 3; i++) { context.beginPath(); context.moveTo(-r * 0.25 + i * r * 0.25, side * r * 0.18); context.lineTo(-r * 0.4 + i * r * 0.3, side * r * 0.55); context.stroke(); }
        context.fillStyle = a; circle(r * 0.62, 0, r * 0.16);
        break;
      case 'spider':
        context.fillStyle = c; circle(-r * 0.32, 0, r * 0.45); circle(r * 0.25, 0, r * 0.33);
        context.strokeStyle = ink; context.lineWidth = 1.5;
        for (let side = -1; side <= 1; side += 2) for (let i = 0; i < 4; i++) { context.beginPath(); context.moveTo(0, 0); context.lineTo(-r * 0.35 + i * r * 0.22, side * r * 0.35); context.lineTo(-r * 0.65 + i * r * 0.3, side * r * (0.8 + (i % 2) * 0.2)); context.stroke(); }
        context.fillStyle = a; circle(r * 0.35, -r * 0.1, r * 0.09); circle(r * 0.35, r * 0.1, r * 0.09);
        break;
      case 'mosquito':
        context.fillStyle = c; ellipse(0, 0, r * 0.7, r * 0.2, 0);
        context.fillStyle = 'rgba(220,240,255,0.45)'; ellipse(-r * 0.1, -r * 0.28, r * 0.4, r * 0.1, -0.3); ellipse(-r * 0.1, r * 0.28, r * 0.4, r * 0.1, 0.3);
        context.strokeStyle = ink; context.lineWidth = 1.2; context.beginPath(); context.moveTo(r * 0.6, 0); context.lineTo(r * 1.2, 0); context.stroke();
        context.fillStyle = a; circle(-r * 0.65, 0, r * 0.16);
        break;
      case 'vine':
        context.strokeStyle = c; context.lineWidth = r * 0.22; context.beginPath(); context.moveTo(0, r * 0.4); context.quadraticCurveTo(-r * 0.2, -r * 0.2, r * 0.1, -r * 0.8); context.stroke();
        context.strokeStyle = a; context.lineWidth = r * 0.12; context.beginPath(); context.moveTo(0, 0); context.bezierCurveTo(r * 0.8, -r * 0.3, r * 0.5, -r * 1.1, r * 1.4, -r * 0.8); context.stroke();
        context.fillStyle = c; for (let i = 0; i < 5; i++) { const ang = i * 1.3; ellipse(Math.cos(ang) * r * 0.65, -r * 0.4 + Math.sin(ang) * r * 0.4, r * 0.18, r * 0.08, ang); }
        context.fillStyle = '#e7c35a'; circle(r * 1.4, -r * 0.8, r * 0.12);
        break;
      case 'crab':
        context.fillStyle = c; ellipse(0, 0, r * 0.8, r * 0.55, 0);
        context.strokeStyle = ink; context.beginPath(); context.ellipse(0, 0, r * 0.8, r * 0.55, 0, 0, TAU); context.stroke();
        context.fillStyle = a; circle(-r * 0.35, -r * 0.15, r * 0.1); circle(-r * 0.35, r * 0.15, r * 0.1);
        context.fillStyle = c; ellipse(-r * 0.85, -r * 0.45, r * 0.32, r * 0.2, -0.5); ellipse(-r * 0.85, r * 0.45, r * 0.32, r * 0.2, 0.5);
        context.strokeStyle = ink; context.lineWidth = 1.2;
        for (let side = -1; side <= 1; side += 2) for (let i = 0; i < 3; i++) { context.beginPath(); context.moveTo(-r * 0.2 + i * r * 0.25, side * r * 0.4); context.lineTo(-r * 0.35 + i * r * 0.3, side * r * 0.8); context.stroke(); }
        break;
      case 'jellyfish':
        context.fillStyle = hexAlpha(c, 0.72); context.beginPath(); context.arc(0, 0, r * 0.7, Math.PI, 0); context.quadraticCurveTo(r * 0.5, r * 0.35, 0, r * 0.3); context.quadraticCurveTo(-r * 0.5, r * 0.35, -r * 0.7, 0); context.fill();
        context.strokeStyle = hexAlpha(a, 0.8); context.lineWidth = 1.5;
        for (let i = -2; i <= 2; i++) { context.beginPath(); context.moveTo(i * r * 0.22, r * 0.25); context.quadraticCurveTo(i * r * 0.3 + Math.sin(time + i) * 4, r * 0.7, i * r * 0.22 + Math.cos(time * 2 + i) * 4, r * 1.1); context.stroke(); }
        context.fillStyle = 'rgba(255,255,255,0.38)'; ellipse(-r * 0.2, -r * 0.28, r * 0.25, r * 0.1, -0.4);
        break;
      case 'starfish':
        context.fillStyle = c; context.beginPath();
        for (let i = 0; i < 10; i++) { const ang = -Math.PI / 2 + i / 10 * TAU; const rr = i % 2 ? r * 0.38 : r; const px = Math.cos(ang) * rr; const py = Math.sin(ang) * rr; if (i === 0) context.moveTo(px, py); else context.lineTo(px, py); }
        context.closePath(); context.fill(); context.strokeStyle = ink; context.stroke();
        context.fillStyle = a; circle(0, 0, r * 0.2);
        break;
      case 'bubble':
        context.fillStyle = 'rgba(179,239,255,0.35)'; circle(0, 0, r);
        context.strokeStyle = hexAlpha(c, 0.8); context.beginPath(); context.arc(0, 0, r, 0, TAU); context.stroke();
        context.strokeStyle = 'rgba(255,255,255,0.75)'; context.beginPath(); context.arc(0, 0, r * 0.72, Math.PI * 1.05, Math.PI * 1.55); context.stroke();
        context.fillStyle = a; circle(r * 0.45, -r * 0.42, r * 0.14);
        break;
      case 'sponge':
        context.fillStyle = c; roundedRect(context, -r, -r * 0.8, r * 2, r * 1.6, r * 0.55); context.fill(); context.strokeStyle = ink; context.stroke();
        context.fillStyle = a; for (let i = 0; i < 9; i++) circle(-r * 0.6 + (i * r * 0.35) % (r * 1.3), -r * 0.5 + (i * r * 0.41) % (r * 1.1), r * 0.1);
        break;
      case 'clam':
        context.fillStyle = c; context.beginPath(); context.ellipse(0, mob.closed ? 0 : r * 0.18, r * 0.9, r * 0.55, 0, 0, Math.PI); context.fill(); context.strokeStyle = ink; context.stroke();
        if (!mob.closed) {
          context.fillStyle = '#f3d5d8'; ellipse(0, r * 0.12, r * 0.55, r * 0.2, 0);
          context.fillStyle = '#f9f2dc'; circle(0, r * 0.04, r * 0.12);
        } else {
          context.beginPath(); context.moveTo(-r * 0.8, 0); context.lineTo(r * 0.8, 0); context.stroke();
        }
        break;
      case 'leech':
        context.fillStyle = c; for (let i = -3; i <= 3; i++) circle(i * r * 0.25, Math.sin(i * 1.5 + time * 4) * r * 0.18, r * 0.3 - Math.abs(i) * r * 0.018);
        context.fillStyle = a; circle(r * 0.85, 0, r * 0.18);
        break;
      case 'pufferfish':
        context.fillStyle = c; circle(0, 0, r * 0.72);
        context.strokeStyle = ink; context.beginPath(); context.arc(0, 0, r * 0.72, 0, TAU); context.stroke();
        context.fillStyle = a;
        const spikes = mob.expanded ? 16 : 10;
        for (let i = 0; i < spikes; i++) { const ang = i / spikes * TAU; polygon(context, [[Math.cos(ang) * r * 0.65, Math.sin(ang) * r * 0.65], [Math.cos(ang + 0.12) * r * 0.98, Math.sin(ang + 0.12) * r * 0.98], [Math.cos(ang - 0.12) * r * 0.98, Math.sin(ang - 0.12) * r * 0.98]]); context.fill(); }
        context.fillStyle = '#fff'; circle(r * 0.3, -r * 0.2, r * 0.12); circle(r * 0.3, r * 0.2, r * 0.12); context.fillStyle = ink; circle(r * 0.34, -r * 0.2, r * 0.06); circle(r * 0.34, r * 0.2, r * 0.06);
        break;
      case 'urchin':
        context.strokeStyle = a; context.lineWidth = 2;
        for (let i = 0; i < 16; i++) { const ang = i / 16 * TAU; context.beginPath(); context.moveTo(Math.cos(ang) * r * 0.35, Math.sin(ang) * r * 0.35); context.lineTo(Math.cos(ang) * r, Math.sin(ang) * r); context.stroke(); }
        context.fillStyle = c; circle(0, 0, r * 0.5); context.fillStyle = a; circle(-r * 0.1, -r * 0.1, r * 0.12);
        break;
      case 'leviathan':
        context.fillStyle = c; ellipse(0, 0, r * 0.9, r * 0.55, -0.1);
        context.strokeStyle = ink; context.beginPath(); context.ellipse(0, 0, r * 0.9, r * 0.55, -0.1, 0, TAU); context.stroke();
        context.fillStyle = a; ellipse(-r * 0.45, -r * 0.3, r * 0.3, r * 0.14, -0.5);
        context.fillStyle = '#f4e9b5'; circle(r * 0.55, -r * 0.15, r * 0.1); context.fillStyle = ink; circle(r * 0.58, -r * 0.15, r * 0.05);
        context.strokeStyle = a; context.lineWidth = r * 0.08;
        for (let i = 0; i < 4; i++) { context.beginPath(); context.moveTo(-r * 0.3 + i * r * 0.22, r * 0.25); context.bezierCurveTo(-r * 0.35 + i * r * 0.35, r * 0.8, -r * 0.1 + i * r * 0.2 + Math.sin(time + i) * 10, r * 1.2, -r * 0.2 + i * r * 0.3, r * 1.5); context.stroke(); }
        break;
      case 'roach':
        context.fillStyle = c; ellipse(0, 0, r * 0.75, r * 0.45, 0);
        context.strokeStyle = ink; context.beginPath(); context.ellipse(0, 0, r * 0.75, r * 0.45, 0, 0, TAU); context.stroke();
        context.beginPath(); context.moveTo(0, -r * 0.4); context.lineTo(0, r * 0.4); context.stroke();
        context.strokeStyle = a; context.lineWidth = 1.2; context.beginPath(); context.moveTo(r * 0.7, -r * 0.15); context.quadraticCurveTo(r * 1.2, -r * 0.5, r * 1.25, -r * 0.1); context.moveTo(r * 0.7, r * 0.15); context.quadraticCurveTo(r * 1.2, r * 0.5, r * 1.25, r * 0.1); context.stroke();
        break;
      case 'fly':
        context.fillStyle = c; ellipse(0, 0, r * 0.55, r * 0.3, 0);
        context.fillStyle = 'rgba(205,230,245,0.45)'; ellipse(-r * 0.1, -r * 0.35, r * 0.45, r * 0.16, -0.4); ellipse(-r * 0.1, r * 0.35, r * 0.45, r * 0.16, 0.4);
        context.fillStyle = a; circle(r * 0.5, -r * 0.15, r * 0.15); circle(r * 0.5, r * 0.15, r * 0.15);
        context.strokeStyle = ink; context.lineWidth = 1; context.beginPath(); context.moveTo(r * 0.2, 0); context.lineTo(r * 1.1, 0); context.stroke();
        break;
      case 'moth':
        context.fillStyle = c; ellipse(0, 0, r * 0.28, r * 0.62, 0);
        context.fillStyle = hexAlpha(a, 0.72); ellipse(-r * 0.4, -r * 0.25, r * 0.48, r * 0.3, -0.35); ellipse(-r * 0.4, r * 0.25, r * 0.48, r * 0.3, 0.35);
        context.strokeStyle = ink; context.lineWidth = 1; context.beginPath(); context.moveTo(r * 0.15, -r * 0.4); context.quadraticCurveTo(r * 0.6, -r * 0.8, r * 0.8, -r * 0.5); context.moveTo(r * 0.15, r * 0.4); context.quadraticCurveTo(r * 0.6, r * 0.8, r * 0.8, r * 0.5); context.stroke();
        break;
      case 'silverfish':
        context.fillStyle = c;
        for (let i = -4; i <= 4; i++) circle(i * r * 0.2, Math.sin(i * 0.9 + time * 5) * r * 0.16, r * (0.26 - Math.abs(i) * 0.018));
        context.strokeStyle = ink; context.lineWidth = 1; context.beginPath(); context.moveTo(r * 0.7, -r * 0.1); context.lineTo(r * 1.1, -r * 0.3); context.moveTo(r * 0.7, r * 0.1); context.lineTo(r * 1.1, r * 0.3); context.stroke();
        break;
      case 'slime':
        context.fillStyle = hexAlpha(c, 0.85); context.beginPath(); context.moveTo(-r, r * 0.7); context.bezierCurveTo(-r * 1.15, -r * 0.25, -r * 0.45, -r * 0.9, 0, -r * 0.78); context.bezierCurveTo(r * 0.7, -r * 0.95, r * 1.15, -r * 0.2, r, r * 0.7); context.closePath(); context.fill();
        context.strokeStyle = ink; context.stroke();
        context.fillStyle = '#fff'; circle(-r * 0.25, -r * 0.1, r * 0.16); circle(r * 0.22, -r * 0.1, r * 0.16); context.fillStyle = ink; circle(-r * 0.2, -r * 0.1, r * 0.08); circle(r * 0.27, -r * 0.1, r * 0.08);
        context.fillStyle = a; circle(r * 0.42, r * 0.35, r * 0.08); circle(-r * 0.36, r * 0.45, r * 0.06);
        break;
      case 'rat':
        context.fillStyle = c; ellipse(0, 0, r * 0.8, r * 0.5, 0);
        context.strokeStyle = ink; context.beginPath(); context.ellipse(0, 0, r * 0.8, r * 0.5, 0, 0, TAU); context.stroke();
        context.fillStyle = a; circle(r * 0.7, -r * 0.4, r * 0.3); circle(r * 0.7, r * 0.4, r * 0.3);
        context.fillStyle = '#fff'; circle(r * 0.85, -r * 0.15, r * 0.09); circle(r * 0.85, r * 0.15, r * 0.09); context.fillStyle = ink; circle(r * 0.88, -r * 0.15, r * 0.045); circle(r * 0.88, r * 0.15, r * 0.045);
        context.strokeStyle = a; context.lineWidth = 1.8; context.beginPath(); context.moveTo(-r * 0.75, 0); context.quadraticCurveTo(-r * 1.2, -r * 0.5, -r * 1.35, r * 0.1); context.stroke();
        break;
      case 'barrel':
        context.fillStyle = c; roundedRect(context, -r * 0.7, -r, r * 1.4, r * 2, r * 0.35); context.fill(); context.strokeStyle = ink; context.stroke();
        context.strokeStyle = a; context.lineWidth = 2; context.beginPath(); context.moveTo(-r * 0.7, -r * 0.35); context.lineTo(r * 0.7, -r * 0.35); context.moveTo(-r * 0.7, r * 0.35); context.lineTo(r * 0.7, r * 0.35); context.stroke();
        context.fillStyle = a; for (let i = 0; i < 5; i++) circle(-r * 0.45 + (i * r * 0.35) % (r * 1.1), -r * 0.7 + (i * r * 0.4) % (r * 1.3), r * 0.12);
        break;
      default:
        context.fillStyle = c; circle(0, 0, r * 0.7);
        context.strokeStyle = ink; context.beginPath(); context.arc(0, 0, r * 0.7, 0, TAU); context.stroke();
        break;
    }
  }

  function drawProjectileEntity(projectile, time) {
    ctx.save();
    const speed = Math.hypot(projectile.vx || 0, projectile.vy || 0);
    const dirX = speed > 0 ? projectile.vx / speed : 1;
    const dirY = speed > 0 ? projectile.vy / speed : 0;
    ctx.strokeStyle = hexAlpha(projectile.color || '#fff', 0.45);
    ctx.lineWidth = Math.max(1, (projectile.radius || 5) * 0.7);
    ctx.beginPath(); ctx.moveTo(projectile.x - dirX * 18, projectile.y - dirY * 18); ctx.lineTo(projectile.x, projectile.y); ctx.stroke();
    if (projectile.petalId) {
      drawPetalSprite(projectile.x, projectile.y, Math.atan2(dirY, dirX), projectile.petalId, 1, 8.5, 1);
    } else {
      ctx.translate(projectile.x, projectile.y);
      ctx.rotate(Math.atan2(dirY, dirX));
      ctx.fillStyle = projectile.color || '#ffe65d';
      ctx.shadowColor = projectile.color || '#ffe65d'; ctx.shadowBlur = 8;
      ctx.beginPath(); ctx.ellipse(0, 0, projectile.radius * 1.4, projectile.radius * 0.75, 0, 0, TAU); ctx.fill();
      ctx.strokeStyle = 'rgba(20,32,24,0.55)'; ctx.lineWidth = 1; ctx.stroke();
    }
    ctx.restore();
  }

  function drawPickupEntity(pickup, time) {
    const bob = Math.sin(time * 3 + pickup.x * 0.015) * 3;
    ctx.save();
    ctx.translate(pickup.x, pickup.y + bob);
    if (pickup.type === 'xp') {
      const size = clamp(4 + Math.log2(1 + (pickup.value || 1)) * 2.1, 5, 12);
      ctx.rotate(time * 0.8 + pickup.x * 0.01);
      ctx.fillStyle = '#8ee8ff'; ctx.shadowColor = '#8ee8ff'; ctx.shadowBlur = 10;
      polygon(ctx, [[0, -size], [size * 0.7, 0], [0, size], [-size * 0.7, 0]]); ctx.fill();
      ctx.strokeStyle = 'rgba(20,32,24,0.6)'; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.7)'; polygon(ctx, [[0, -size * 0.6], [size * 0.28, 0], [0, size * 0.2], [-size * 0.28, 0]]); ctx.fill();
    } else {
      const rarity = B.getRarity(pickup.rarity || 0);
      ctx.shadowColor = rarity.color; ctx.shadowBlur = 8;
      ctx.fillStyle = hexAlpha(rarity.color, 0.22);
      ctx.beginPath(); ctx.arc(0, 0, 15, 0, TAU); ctx.fill();
      ctx.strokeStyle = rarity.color; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(0, 0, 15, 0, TAU); ctx.stroke();
      drawPetalSprite(0, 0, -0.3 + Math.sin(time * 2 + pickup.x) * 0.15, pickup.petalId, pickup.rarity || 0, 13, 1);
    }
    ctx.restore();
  }

  function drawSummonEntity(summon, time) {
    ctx.save();
    ctx.translate(summon.x, summon.y);
    ctx.strokeStyle = 'rgba(126, 239, 109, 0.4)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(0, 0, (summon.kind === 'tornado' ? 30 : 12), 0, TAU); ctx.stroke();
    if (summon.kind === 'ant') {
      ctx.fillStyle = '#e0b35d'; ctx.strokeStyle = '#142018'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(-7, 0, 5, 0, TAU); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.arc(0, 0, 4, 0, TAU); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.arc(6, 0, 5, 0, TAU); ctx.fill(); ctx.stroke();
      for (let i = -1; i <= 1; i++) { ctx.beginPath(); ctx.moveTo(i * 3, 3); ctx.lineTo(i * 5, 10); ctx.stroke(); }
    } else if (summon.kind === 'beetle') {
      ctx.fillStyle = '#5e8fa8'; ctx.strokeStyle = '#142018'; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.ellipse(0, 0, 12, 8, 0, 0, TAU); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, -7); ctx.lineTo(0, 7); ctx.stroke();
      ctx.fillStyle = '#d4eced'; ctx.beginPath(); ctx.arc(9, 0, 4, 0, TAU); ctx.fill(); ctx.stroke();
    } else {
      for (let i = 0; i < 6; i++) {
        const y = -25 + i * 9;
        const width = 7 + i * 3;
        ctx.strokeStyle = 'rgba(216,186,114,' + (0.55 - i * 0.05) + ')'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.ellipse(Math.sin(time * 5 + i) * 4, y, width, 4, 0, 0, Math.PI * 1.4); ctx.stroke();
      }
    }
    ctx.restore();
  }

  function drawEffectEntity(effect, time) {
    const lifeRatio = effect.maxLife > 0 ? clamp(effect.life / effect.maxLife, 0, 1) : 0;
    ctx.save();
    ctx.globalAlpha = clamp(lifeRatio * 1.4, 0, 1);
    if (effect.type === 'pollenCloud') {
      ctx.fillStyle = hexAlpha(effect.color || '#f6df69', 0.16); ctx.beginPath(); ctx.arc(effect.x, effect.y, effect.radius, 0, TAU); ctx.fill();
      ctx.strokeStyle = hexAlpha(effect.color || '#f6df69', 0.35); ctx.stroke();
      for (let i = 0; i < 8; i++) { const ang = i * 2.4 + time; ctx.fillStyle = hexAlpha(effect.color || '#f6df69', 0.5); ctx.beginPath(); ctx.arc(effect.x + Math.cos(ang) * effect.radius * 0.6, effect.y + Math.sin(ang) * effect.radius * 0.45, 2.2, 0, TAU); ctx.fill(); }
    } else if (effect.type === 'webTrap') {
      ctx.strokeStyle = hexAlpha(effect.color || '#e9eef0', 0.52); ctx.lineWidth = 1.1;
      for (let i = 0; i < 8; i++) { const ang = i / 8 * TAU; ctx.beginPath(); ctx.moveTo(effect.x, effect.y); ctx.lineTo(effect.x + Math.cos(ang) * effect.radius, effect.y + Math.sin(ang) * effect.radius); ctx.stroke(); }
      for (let ring = 0.25; ring <= 0.9; ring += 0.2) { ctx.beginPath(); ctx.arc(effect.x, effect.y, effect.radius * ring, 0, TAU); ctx.stroke(); }
    } else if (effect.type === 'gravityWell') {
      const gradient = ctx.createRadialGradient(effect.x, effect.y, 2, effect.x, effect.y, effect.radius);
      gradient.addColorStop(0, 'rgba(35, 10, 55, 0.8)'); gradient.addColorStop(0.55, 'rgba(121, 47, 160, 0.34)'); gradient.addColorStop(1, 'rgba(199, 109, 255, 0)');
      ctx.fillStyle = gradient; ctx.beginPath(); ctx.arc(effect.x, effect.y, effect.radius, 0, TAU); ctx.fill();
      for (let i = 0; i < 3; i++) { ctx.strokeStyle = hexAlpha('#c76dff', 0.45); ctx.beginPath(); ctx.ellipse(effect.x, effect.y, effect.radius * (0.35 + i * 0.2), effect.radius * 0.2, time * (1 + i * 0.3), 0, TAU); ctx.stroke(); }
    } else if (effect.type === 'shockwave' || effect.type === 'bossRing') {
      ctx.strokeStyle = hexAlpha(effect.color || '#fff', 0.8); ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(effect.x, effect.y, effect.radius, 0, TAU); ctx.stroke();
      ctx.strokeStyle = hexAlpha(effect.color || '#fff', 0.25); ctx.lineWidth = 12;
      ctx.beginPath(); ctx.arc(effect.x, effect.y, effect.radius * 0.92, 0, TAU); ctx.stroke();
    } else if (effect.type === 'explosion') {
      const gradient = ctx.createRadialGradient(effect.x, effect.y, 2, effect.x, effect.y, effect.radius);
      gradient.addColorStop(0, 'rgba(255,255,190,0.9)'); gradient.addColorStop(0.35, 'rgba(255,157,61,0.7)'); gradient.addColorStop(1, 'rgba(180,40,20,0)');
      ctx.fillStyle = gradient; ctx.beginPath(); ctx.arc(effect.x, effect.y, effect.radius * (1 - lifeRatio * 0.4), 0, TAU); ctx.fill();
    } else if (effect.type === 'beam') {
      const target = effect.data || {};
      ctx.strokeStyle = hexAlpha(effect.color || '#ff5d8f', 0.9); ctx.lineWidth = 5;
      ctx.beginPath(); ctx.moveTo(effect.x, effect.y); ctx.lineTo(target.targetX || effect.x, target.targetY || effect.y); ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 1.8;
      ctx.beginPath(); ctx.moveTo(effect.x, effect.y); ctx.lineTo(target.targetX || effect.x, target.targetY || effect.y); ctx.stroke();
    } else if (effect.type === 'poisonCloud') {
      ctx.fillStyle = hexAlpha(effect.color || '#9de36a', 0.2); ctx.beginPath(); ctx.arc(effect.x, effect.y, effect.radius, 0, TAU); ctx.fill();
      for (let i = 0; i < 12; i++) { const ang = i * 2.1 + time * 0.6; const rr = effect.radius * (0.25 + (i % 4) * 0.15); ctx.fillStyle = hexAlpha(effect.color || '#9de36a', 0.36); ctx.beginPath(); ctx.arc(effect.x + Math.cos(ang) * rr, effect.y + Math.sin(ang) * rr, 7 + (i % 3) * 3, 0, TAU); ctx.fill(); }
    } else if (effect.type === 'tentacleSlam') {
      const progress = 1 - lifeRatio;
      if (progress < 0.65) {
        ctx.strokeStyle = 'rgba(123, 210, 207, 0.65)'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(effect.x, effect.y, effect.radius * (0.5 + progress * 0.5), 0, TAU); ctx.stroke();
        ctx.fillStyle = 'rgba(123, 210, 207, 0.08)'; ctx.beginPath(); ctx.arc(effect.x, effect.y, effect.radius, 0, TAU); ctx.fill();
      } else {
        ctx.strokeStyle = 'rgba(181, 255, 250, 0.8)'; ctx.lineWidth = 8;
        ctx.beginPath(); ctx.arc(effect.x, effect.y, effect.radius * 0.7, 0, TAU); ctx.stroke();
        ctx.fillStyle = 'rgba(123, 210, 207, 0.2)'; ctx.beginPath(); ctx.arc(effect.x, effect.y, effect.radius, 0, TAU); ctx.fill();
      }
    }
    ctx.restore();
  }

  const UNDER_EFFECTS = new Set(['pollenCloud', 'webTrap', 'gravityWell', 'poisonCloud', 'tentacleSlam']);

  // -------------------------------------------------------------------------
  // Particles and floating text
  // -------------------------------------------------------------------------
  function updateParticles(dt) {
    for (let i = state.particles.length - 1; i >= 0; i--) {
      const particle = state.particles[i];
      particle.life -= dt;
      if (particle.life <= 0) { state.particles.splice(i, 1); continue; }
      particle.vy += particle.gravity * dt;
      particle.vx *= Math.max(0, 1 - dt * 2.5);
      particle.vy *= Math.max(0, 1 - dt * 1.2);
      particle.x += particle.vx * dt;
      particle.y += particle.vy * dt;
    }
    for (let i = state.texts.length - 1; i >= 0; i--) {
      const text = state.texts[i];
      text.life -= dt;
      if (text.life <= 0) { state.texts.splice(i, 1); continue; }
      text.x += text.vx * dt;
      text.y += text.vy * dt;
      text.vy *= Math.max(0, 1 - dt * 2);
    }
  }

  function drawParticles() {
    for (const particle of state.particles) {
      ctx.globalAlpha = clamp(particle.life / particle.maxLife, 0, 1);
      ctx.fillStyle = particle.color;
      const half = particle.size * clamp(particle.life / particle.maxLife, 0.2, 1);
      ctx.fillRect(particle.x - half, particle.y - half, half * 2, half * 2);
    }
    ctx.globalAlpha = 1;
    for (const text of state.texts) {
      const alpha = clamp(text.life / text.maxLife, 0, 1);
      ctx.globalAlpha = alpha;
      ctx.textAlign = 'center';
      ctx.font = '900 13px "Trebuchet MS", sans-serif';
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = 'rgba(8,12,9,0.8)';
      ctx.strokeText(text.text, text.x, text.y);
      ctx.fillStyle = 'rgba(8,12,9,0.9)';
      ctx.fillText(text.text, text.x + 2, text.y + 2);
      ctx.fillStyle = text.color;
      ctx.fillText(text.text, text.x, text.y);
    }
    ctx.globalAlpha = 1;
  }

  // -------------------------------------------------------------------------
  // Minimap and compass
  // -------------------------------------------------------------------------
  function buildMinimapCache() {
    const size = 96;
    const cache = document.createElement('canvas');
    cache.width = size;
    cache.height = size;
    const cacheCtx = cache.getContext('2d');
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const worldX = (x + 0.5) / size * B.WORLD.SIZE;
        const worldY = (y + 0.5) / size * B.WORLD.SIZE;
        cacheCtx.fillStyle = B.BIOMES[B.getBiomeAt(worldX, worldY)].color;
        cacheCtx.fillRect(x, y, 1, 1);
      }
    }
    state.minimapCache = cache;
  }

  function drawMinimap(time) {
    const size = 190;
    minimapCtx.clearRect(0, 0, size, size);
    if (!state.minimapCache) buildMinimapCache();
    minimapCtx.save();
    minimapCtx.imageSmoothingEnabled = false;
    minimapCtx.drawImage(state.minimapCache, 0, 0, size, size);
    minimapCtx.restore();
    minimapCtx.strokeStyle = 'rgba(9,17,11,0.45)';
    minimapCtx.lineWidth = 1;
    minimapCtx.strokeRect(0.5, 0.5, size - 1, size - 1);
    const scale = size / B.WORLD.SIZE;
    for (const portal of (state.portals || B.PORTALS || [])) {
      minimapCtx.fillStyle = portal.color || '#fff';
      minimapCtx.strokeStyle = 'rgba(10,16,12,0.7)';
      minimapCtx.lineWidth = 0.7;
      minimapCtx.beginPath(); minimapCtx.arc(portal.x * scale, portal.y * scale, 1.7, 0, TAU); minimapCtx.fill(); minimapCtx.stroke();
    }
    for (const boss of state.bosses) {
      const x = boss.x * scale;
      const y = boss.y * scale;
      const color = rarityColor(boss.rarity);
      minimapCtx.save();
      minimapCtx.translate(x, y);
      minimapCtx.fillStyle = color;
      minimapCtx.strokeStyle = '#142018';
      minimapCtx.lineWidth = 1.4;
      if (boss.rarity >= 7) {
        minimapCtx.beginPath();
        for (let i = 0; i < 10; i++) { const ang = -Math.PI / 2 + i / 10 * TAU; const rr = i % 2 ? 3 : 7; const px = Math.cos(ang) * rr; const py = Math.sin(ang) * rr; if (i === 0) minimapCtx.moveTo(px, py); else minimapCtx.lineTo(px, py); }
        minimapCtx.closePath(); minimapCtx.fill(); minimapCtx.stroke();
      } else {
        minimapCtx.beginPath(); minimapCtx.moveTo(0, -6); minimapCtx.lineTo(5, 0); minimapCtx.lineTo(0, 6); minimapCtx.lineTo(-5, 0); minimapCtx.closePath(); minimapCtx.fill(); minimapCtx.stroke();
      }
      minimapCtx.restore();
    }
    for (const mate of state.squadmates) {
      if (!mate.alive) continue;
      minimapCtx.fillStyle = '#72c8ff';
      minimapCtx.strokeStyle = '#0d2532';
      minimapCtx.lineWidth = 1.2;
      minimapCtx.beginPath(); minimapCtx.arc(mate.x * scale, mate.y * scale, 3.4, 0, TAU); minimapCtx.fill(); minimapCtx.stroke();
    }
    if (state.selfRender) {
      const x = state.selfRender.x * scale;
      const y = state.selfRender.y * scale;
      minimapCtx.save();
      minimapCtx.translate(x, y);
      minimapCtx.rotate(state.selfRender.angle + Math.PI / 2);
      minimapCtx.fillStyle = '#fff9e9';
      minimapCtx.strokeStyle = '#142018';
      minimapCtx.lineWidth = 1.5;
      minimapCtx.beginPath(); minimapCtx.moveTo(0, -6); minimapCtx.lineTo(4.5, 4); minimapCtx.lineTo(0, 2); minimapCtx.lineTo(-4.5, 4); minimapCtx.closePath(); minimapCtx.fill(); minimapCtx.stroke();
      minimapCtx.restore();
    }
    minimapCtx.strokeStyle = 'rgba(255,249,233,0.55)';
    minimapCtx.lineWidth = 1;
    minimapCtx.beginPath(); minimapCtx.arc(state.camera.x * scale, state.camera.y * scale, Math.max(8, state.view.width / state.camera.zoom * 0.035), 0, TAU); minimapCtx.stroke();
  }

  function hasActivePetal(petalId) {
    const petal = state.inventory.active.find(p => p && p.petalId === petalId);
    if (!petal) return false;
    const view = findPetalView(petal.uid);
    return !view || view.hp > 0;
  }

  function drawCompass() {
    if (!hasActivePetal('compass') || !state.selfRender) return;
    const centerX = state.view.width / 2;
    const centerY = state.view.height / 2;
    const radius = Math.min(150, Math.min(state.view.width, state.view.height) * 0.18);
    const targets = state.bosses.filter(boss => boss.rarity >= 6).slice(0, 4);
    targets.forEach((boss, index) => {
      const angle = Math.atan2(boss.y - state.selfRender.y, boss.x - state.selfRender.x);
      const x = centerX + Math.cos(angle) * radius;
      const y = centerY + Math.sin(angle) * radius;
      const color = rarityColor(boss.rarity);
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.fillStyle = color;
      ctx.strokeStyle = '#142018';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(10, 0); ctx.lineTo(-5, -7); ctx.lineTo(-2, 0); ctx.lineTo(-5, 7); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.restore();
      if (state.view.width > 780) {
        const distance = Math.round(Math.hypot(boss.x - state.selfRender.x, boss.y - state.selfRender.y));
        ctx.save();
        ctx.font = '900 8px "Trebuchet MS", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(8,12,9,0.7)';
        const label = boss.name + ' · ' + distance;
        const width = ctx.measureText(label).width + 8;
        roundedRect(ctx, x - width / 2, y + 10, width, 13, 5); ctx.fill();
        ctx.fillStyle = color;
        ctx.fillText(label, x, y + 20);
        ctx.restore();
      }
    });
  }

  // -------------------------------------------------------------------------
  // Input
  // -------------------------------------------------------------------------
  const MOVE_KEYS = new Set(['w', 'a', 's', 'd', 'arrowup', 'arrowleft', 'arrowdown', 'arrowright']);

  function isUiBlocked() {
    return state.craft.open || state.squadOpen || state.inventoryOpen || (document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA'));
  }

  function movementVector() {
    let x = 0;
    let y = 0;
    if (state.keys.has('w') || state.keys.has('arrowup')) y -= 1;
    if (state.keys.has('s') || state.keys.has('arrowdown')) y += 1;
    if (state.keys.has('a') || state.keys.has('arrowleft')) x -= 1;
    if (state.keys.has('d') || state.keys.has('arrowright')) x += 1;
    if (x || y) {
      const length = Math.hypot(x, y);
      return { x: x / length, y: y / length };
    }
    if (state.settings.mouseFollow && state.selfRender) {
      const dx = state.mouse.worldX - state.selfRender.x;
      const dy = state.mouse.worldY - state.selfRender.y;
      const length = Math.hypot(dx, dy);
      if (length > 18) return { x: dx / length, y: dy / length };
    }
    return { x: 0, y: 0 };
  }

  function aimAngle() {
    if (!state.selfRender) return 0;
    return Math.atan2(state.mouse.worldY - state.selfRender.y, state.mouse.worldX - state.selfRender.x);
  }

  function sendInput(now) {
    if (!state.joined || !state.connected) return;
    if (now - state.lastInputAt < 1000 / 30) return;
    state.lastInputAt = now;
    const blocked = isUiBlocked() || !state.self || !state.self.alive;
    const move = blocked ? { x: 0, y: 0 } : movementVector();
    const attack = !blocked && (state.mouse.left || state.keys.has(' '));
    const defense = !blocked && (state.mouse.right || state.keys.has('shift'));
    socket.emit('input', { mx: move.x, my: move.y, attack, defense, aim: aimAngle() });
  }

  window.addEventListener('keydown', event => {
    const key = event.key.toLowerCase();
    const target = event.target;
    const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');
    if (typing) {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (target.id === 'chat-input') sendChat();
      } else if (event.key === 'Escape') {
        target.blur();
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (state.joined) $('chat-input').focus();
      return;
    }
    if (event.key === '/' && state.joined && state.inventoryOpen) {
      event.preventDefault();
      const search = $('inventory-search');
      if (search) search.focus();
      return;
    }
    if (event.key === 'Escape') {
      if (state.craft.open) closeCraft();
      if (state.squadOpen) closeSquad();
      if (state.inventoryOpen) closeInventory();
      $('tooltip').classList.add('hidden');
      return;
    }
    if (!state.joined) return;
    if (key === 'i' || key === 'tab') {
      event.preventDefault();
      if (state.inventoryOpen) closeInventory(); else openInventory();
      return;
    }
    if (key === 'c') {
      if (state.craft.open) closeCraft(); else openCraft();
      return;
    }
    if (key === 'x') {
      if (state.squadOpen) closeSquad(); else openSquad();
      return;
    }
    if (state.craft.open || state.squadOpen || state.inventoryOpen) return;
    if (MOVE_KEYS.has(key) || key === ' ' || key === 'shift') {
      state.keys.add(key);
      if (key === ' ') event.preventDefault();
    }
    if (/^[0-9]$/.test(key)) {
      const index = key === '0' ? 9 : Number(key) - 1;
      if (index < state.inventory.unlocked) socket.emit('swapSlot', index);
      return;
    }
    if (key === 'r') {
      const index = state.hoverSlot ? state.hoverSlot.index : state.inventory.selected;
      if (index < state.inventory.unlocked) socket.emit('swapSlot', index);
    }
  });

  window.addEventListener('keyup', event => {
    state.keys.delete(event.key.toLowerCase());
  });

  window.addEventListener('blur', () => { state.keys.clear(); state.mouse.left = false; state.mouse.right = false; });

  canvas.addEventListener('mousedown', event => {
    sound.init();
    if (event.button === 0) { state.mouse.left = true; sound.shoot(); }
    if (event.button === 2) state.mouse.right = true;
    event.preventDefault();
  });
  window.addEventListener('mouseup', event => {
    if (event.button === 0) state.mouse.left = false;
    if (event.button === 2) state.mouse.right = false;
  });
  canvas.addEventListener('contextmenu', event => event.preventDefault());
  window.addEventListener('mousemove', event => {
    const rect = canvas.getBoundingClientRect();
    state.mouse.x = event.clientX - rect.left;
    state.mouse.y = event.clientY - rect.top;
  });
  window.addEventListener('resize', resize);

  // -------------------------------------------------------------------------
  // Render orchestration
  // -------------------------------------------------------------------------
  function render(now, dt) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, state.view.width, state.view.height);
    if (!state.joined) return;
    const bounds = viewBounds(150);
    const time = now / 1000;
    ctx.save();
    ctx.translate(state.view.width / 2, state.view.height / 2);
    ctx.scale(state.camera.zoom, state.camera.zoom);
    ctx.translate(-state.camera.x, -state.camera.y);
    drawGround(bounds);
    drawDecorations(bounds);
    drawHazards(bounds, time);

    for (const pickup of interpolators.pickups.all(now)) {
      if (visible(pickup.x, pickup.y, 20, bounds)) drawPickupEntity(pickup, time);
    }
    for (const effect of interpolators.effects.all(now)) {
      if (UNDER_EFFECTS.has(effect.type) && visible(effect.x, effect.y, effect.radius, bounds)) drawEffectEntity(effect, time);
    }

    drawStaticWorld(bounds);
    drawPortals(bounds, time);

    for (const summon of interpolators.summons.all(now)) {
      if (visible(summon.x, summon.y, 40, bounds)) drawSummonEntity(summon, time);
    }
    const mobs = interpolators.mobs.all(now).filter(mob => visible(mob.x, mob.y, (mob.radius || 20) + 30, bounds));
    mobs.sort((a, b) => a.y - b.y);
    for (const mob of mobs) drawMobEntity(mob, time);

    const others = interpolators.players.all(now).filter(player => player.alive && visible(player.x, player.y, 100, bounds));
    others.sort((a, b) => a.y - b.y);
    for (const player of others) drawPlayerEntity(player, false);
    if (state.self) drawPlayerEntity(state.self, true);

    for (const projectile of interpolators.projectiles.all(now)) {
      if (visible(projectile.x, projectile.y, 30, bounds)) drawProjectileEntity(projectile, time);
    }
    for (const effect of interpolators.effects.all(now)) {
      if (!UNDER_EFFECTS.has(effect.type) && visible(effect.x, effect.y, effect.radius, bounds)) drawEffectEntity(effect, time);
    }

    drawParticles();
    ctx.restore();

    drawCompass();
    if (state.hurtFlash > 0) {
      const gradient = ctx.createRadialGradient(state.view.width / 2, state.view.height / 2, Math.min(state.view.width, state.view.height) * 0.25, state.view.width / 2, state.view.height / 2, Math.max(state.view.width, state.view.height) * 0.75);
      gradient.addColorStop(0, 'rgba(180, 15, 30, 0)');
      gradient.addColorStop(1, 'rgba(180, 15, 30, ' + (state.hurtFlash * 0.34) + ')');
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, state.view.width, state.view.height);
    }
    drawMinimap(time);
  }

  // -------------------------------------------------------------------------
  // Main loop and UI wiring
  // -------------------------------------------------------------------------
  let lastFrame = performance.now();
  let lastHotbarRefresh = 0;
  function frame(now) {
    const dt = Math.min(0.05, Math.max(0, (now - lastFrame) / 1000));
    lastFrame = now;
    if (state.joined) {
      updateSelfRender(dt);
      updateCamera(dt);
      updateMouseWorld();
      sendInput(now);
      updateParticles(dt);
      if (state.hurtFlash > 0) state.hurtFlash = Math.max(0, state.hurtFlash - dt * 2.6);
      render(now, dt);
      if (now - lastHotbarRefresh > 250) {
        lastHotbarRefresh = now;
        renderHotbar();
        if (state.hoverSlot) refreshTooltip();
      }
    }
    requestAnimationFrame(frame);
  }

  function refreshSavedLogin() {
    const box = $('saved-login');
    if (!box) return;
    const auth = storedAuth();
    box.classList.toggle('hidden', !auth);
    const cont = $('saved-continue');
    if (cont && auth) cont.textContent = 'Continue as ' + auth.name;
  }

  function setAuthMode(mode) {
    state.authMode = mode;
    document.querySelectorAll('.auth-mode').forEach(button => {
      button.classList.toggle('active', button.dataset.mode === mode);
    });
    $('password-field').classList.toggle('hidden', mode === 'guest');
    $('auth-hint').textContent = mode === 'signup'
      ? 'Create an account: your level, petals and ring auto-save forever.'
      : 'Welcome back: your saved progress loads automatically.';
    $('play-button').textContent = mode === 'login' ? 'LOG IN' : mode === 'signup' ? 'SIGN UP & PLAY' : 'PLAY';
  }

  function wireUi() {
    let chosenColor = '#f4a6c1';
    document.querySelectorAll('.auth-mode').forEach(button => {
      button.addEventListener('click', () => setAuthMode(button.dataset.mode));
    });
    const savedContinue = $('saved-continue');
    if (savedContinue) savedContinue.addEventListener('click', () => {
      sound.init();
      $('connection-label').textContent = 'Loading your saved flower...';
      if (state.connected) emitTokenLogin();
      else {
        const wait = setInterval(() => { if (state.connected) { clearInterval(wait); emitTokenLogin(); } }, 120);
      }
    });
    const savedLogout = $('saved-logout');
    if (savedLogout) savedLogout.addEventListener('click', () => {
      try { localStorage.removeItem('bloom_auth'); } catch (_) {}
      refreshSavedLogin();
      location.reload();
    });
    refreshSavedLogin();
    document.querySelectorAll('.swatch').forEach(button => {
      button.addEventListener('click', () => {
        document.querySelectorAll('.swatch').forEach(b => b.classList.remove('selected'));
        button.classList.add('selected');
        chosenColor = button.dataset.color;
        $('color-picker').value = chosenColor;
      });
    });
    $('color-picker').addEventListener('input', event => {
      chosenColor = event.target.value;
      document.querySelectorAll('.swatch').forEach(b => b.classList.remove('selected'));
    });
    $('play-button').addEventListener('click', () => {
      const name = $('username-input').value.trim();
      if (!name) {
        $('username-input').focus();
        $('username-input').style.borderColor = '#d33c4e';
        setTimeout(() => { $('username-input').style.borderColor = ''; }, 700);
        return;
      }
      const password = $('password-input') ? $('password-input').value : '';
      if (state.authMode !== 'guest' && password.length < 4) {
        $('password-input').focus();
        $('password-input').style.borderColor = '#d33c4e';
        setTimeout(() => { $('password-input').style.borderColor = ''; }, 700);
        $('connection-label').textContent = 'Password needs at least 4 characters.';
        $('connection-label').classList.add('error');
        return;
      }
      sound.init();
      state.identity.name = name.slice(0, 16);
      state.identity.color = chosenColor;
      const sendAuth = () => {
        if (state.authMode === 'login') socket.emit('login', { name: state.identity.name, password, color: chosenColor });
        else if (state.authMode === 'signup') socket.emit('signup', { name: state.identity.name, password, color: chosenColor });
        else emitJoin();
      };
      $('connection-label').textContent = state.authMode === 'guest'
        ? 'Planting your petals...'
        : (state.authMode === 'signup' ? 'Creating your account...' : 'Logging you in...');
      $('connection-label').classList.remove('error');
      if (state.connected) sendAuth();
      else {
        const wait = setInterval(() => {
          if (state.connected) { clearInterval(wait); sendAuth(); }
        }, 120);
      }
    });
    const passwordInput = $('password-input');
    if (passwordInput) passwordInput.addEventListener('keydown', event => { if (event.key === 'Enter') $('play-button').click(); });
    $('username-input').addEventListener('keydown', event => { if (event.key === 'Enter') $('play-button').click(); });

    $('chat-input').addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); sendChat(); }
      if (event.key === 'Escape') event.target.blur();
    });
    $('tab-local').addEventListener('click', () => setChatChannel('local'));
    $('tab-global').addEventListener('click', () => setChatChannel('global'));

    $('inventory-button').addEventListener('click', () => state.inventoryOpen ? closeInventory() : openInventory());
    $('craft-button').addEventListener('click', () => state.craft.open ? closeCraft() : openCraft());
    $('squad-button').addEventListener('click', () => state.squadOpen ? closeSquad() : openSquad());
    $('mouse-button').addEventListener('click', () => {
      state.settings.mouseFollow = !state.settings.mouseFollow;
      $('mouse-toggle-state').textContent = state.settings.mouseFollow ? 'ON' : 'OFF';
      $('mouse-toggle-state').style.color = state.settings.mouseFollow ? '#7eef6d' : '#ffe65d';
    });
    $('sound-button').addEventListener('click', () => {
      state.settings.sound = !state.settings.sound;
      sound.setEnabled(state.settings.sound);
      $('sound-toggle-state').textContent = state.settings.sound ? 'ON' : 'OFF';
      $('sound-toggle-state').style.color = state.settings.sound ? '#7eef6d' : '#ff8585';
    });
    $('craft-submit').addEventListener('click', () => {
      if (state.craft.selected.length !== 5) return;
      socket.emit('craft', { uids: state.craft.selected.slice() });
      $('craft-submit').textContent = 'FUSING...';
      $('craft-submit').disabled = true;
    });
    const megaButton = $('mega-craft-submit');
    if (megaButton) megaButton.addEventListener('click', () => {
      megaButton.disabled = true;
      megaButton.textContent = 'MEGA-CRAFTING...';
      socket.emit('craftBulk');
    });

    buildRarityChips('inventory-rarity-chips', value => {
      state.invFilters.rarity = value;
      renderInventory();
    });
    buildRarityChips('craft-rarity-chips', value => {
      state.craftFilters.rarity = value;
      renderCraft();
    });

    const invSearch = $('inventory-search');
    if (invSearch) invSearch.addEventListener('input', () => {
      state.invFilters.query = invSearch.value;
      renderInventory();
    });
    const invCategory = $('inventory-category');
    if (invCategory) invCategory.addEventListener('change', () => {
      state.invFilters.category = invCategory.value;
      renderInventory();
    });
    const invSort = $('inventory-sort');
    if (invSort) invSort.addEventListener('change', () => {
      state.invFilters.sort = invSort.value;
      renderInventory();
    });
    const invGrouped = $('inventory-grouped');
    if (invGrouped) invGrouped.addEventListener('change', () => {
      state.invFilters.grouped = invGrouped.checked;
      renderInventory();
    });
    const equipBest = $('equip-best-button');
    if (equipBest) equipBest.addEventListener('click', equipBestPetals);
    const dexTabBtn = $('inv-view-dex');
    if (dexTabBtn) dexTabBtn.addEventListener('click', () => { state.invView = 'dex'; renderInventory(); });
    const backpackTabBtn = $('inv-view-backpack');
    if (backpackTabBtn) backpackTabBtn.addEventListener('click', () => { state.invView = 'backpack'; renderInventory(); });

    const craftSearch = $('craft-search');
    if (craftSearch) craftSearch.addEventListener('input', () => {
      state.craftFilters.query = craftSearch.value;
      renderCraft();
    });
    const craftGrouped = $('craft-grouped');
    if (craftGrouped) craftGrouped.addEventListener('change', () => {
      state.craftFilters.grouped = craftGrouped.checked;
      renderCraft();
    });
    document.querySelectorAll('[data-close]').forEach(button => {
      button.addEventListener('click', () => {
        if (button.dataset.close === 'craft') closeCraft();
        if (button.dataset.close === 'squad') closeSquad();
        if (button.dataset.close === 'inventory') closeInventory();
      });
    });
    document.querySelectorAll('.modal').forEach(modal => {
      modal.addEventListener('mousedown', event => {
        if (event.target !== modal) return;
        if (modal.id === 'craft-modal') closeCraft();
        else if (modal.id === 'inventory-modal') closeInventory();
        else closeSquad();
      });
    });
  }

  buildHotbar();
  (function buildBiomeLegend() {
    const legend = $('biome-legend');
    if (!legend) return;
    legend.innerHTML = '';
    for (const biome of B.BIOME_LIST) {
      const span = document.createElement('span');
      span.style.setProperty('--dot', biome.color);
      span.textContent = biome.name;
      legend.appendChild(span);
    }
  })();
  wireUi();
  resize();
  buildMinimapCache();
  setChatChannel('local');
  renderHotbar();
  renderLeaderboard();
  if (new URLSearchParams(window.location.search).has('debug')) {
    window.__BLOOM_DEBUG__ = { state, socket, interpolators, drawPetalAt, drawMobShape, constants: B };
  }
  requestAnimationFrame(frame);


})();
