'use strict';

/*
 * bloom.io authoritative game server.
 * The server owns movement, combat, inventory, loot, mob AI, squads and chat.
 * Snapshots are spatially filtered so each client receives only its viewport.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const B = require('./shared/constants');

const PORT = Number(process.env.PORT) || 3000;
const TICK_MS = 1000 / B.WORLD.TICK_RATE;
const DT = 1 / B.WORLD.TICK_RATE;
const app = express();
const httpServer = http.createServer(app);
const io = new Server(httpServer, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 8000,
  maxHttpBufferSize: 1e6
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/shared', express.static(path.join(__dirname, 'shared')));
app.get('/health', (_req, res) => {
  const p = perfTotals;
  const n = Math.max(1, p.ticks);
  res.json({
    ok: true, players: players.size, tick: tickNumber, mobs: mobs.size,
    perfMsPerTick: {
      players: +(p.players / n).toFixed(2), mobAI: +(p.mobAI / n).toFixed(2),
      separate: +(p.separate / n).toFixed(2), spawners: +(p.spawners / n).toFixed(2),
      collisions: +(p.collisions / n).toFixed(2), projectilesEffects: +(p.projectilesEffects / n).toFixed(2),
      snapshots: +(p.snapshots / n).toFixed(2), total: +(p.total / n).toFixed(2)
    }
  });
});
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

class SpatialGrid {
  constructor(cellSize) {
    this.cellSize = cellSize;
    this.cells = new Map();
  }

  clear() { this.cells.clear(); }

  key(cx, cy) { return cx + ',' + cy; }

  insertAABB(entity, minX, minY, maxX, maxY) {
    const size = this.cellSize;
    const x0 = Math.floor(minX / size);
    const x1 = Math.floor(maxX / size);
    const y0 = Math.floor(minY / size);
    const y1 = Math.floor(maxY / size);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const k = this.key(cx, cy);
        let cell = this.cells.get(k);
        if (!cell) { cell = []; this.cells.set(k, cell); }
        cell.push(entity);
      }
    }
  }

  insert(entity, x, y, radius) {
    const r = radius || 0;
    this.insertAABB(entity, x - r, y - r, x + r, y + r);
  }

  queryRect(x, y, w, h) {
    const size = this.cellSize;
    const x0 = Math.floor(x / size);
    const x1 = Math.floor((x + w) / size);
    const y0 = Math.floor(y / size);
    const y1 = Math.floor((y + h) / size);
    const found = new Map();
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const cell = this.cells.get(this.key(cx, cy));
        if (!cell) continue;
        for (const entity of cell) {
          if (!found.has(entity.id)) found.set(entity.id, entity);
        }
      }
    }
    return [...found.values()];
  }

  queryCircle(x, y, r) { return this.queryRect(x - r, y - r, r * 2, r * 2); }

  // Fast path without de-duplication (entities spanning cells may repeat).
  // Callers guard themselves via cooldowns / hit sets / nearest checks.
  queryCircleRaw(x, y, r) {
    const size = this.cellSize;
    const x0 = Math.floor((x - r) / size);
    const x1 = Math.floor((x + r) / size);
    const y0 = Math.floor((y - r) / size);
    const y1 = Math.floor((y + r) / size);
    const out = [];
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const cell = this.cells.get(cx + ',' + cy);
        if (!cell) continue;
        for (let i = 0; i < cell.length; i++) out.push(cell[i]);
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// World, state and deterministic static geometry
// ---------------------------------------------------------------------------

const worldStatics = B.generateWorldStatics(B.STATIC_WORLD_SEED);
const staticGrid = new SpatialGrid(512);
const players = new Map();
const mobs = new Map();
const projectiles = new Map();
const effects = new Map();
const pickups = new Map();
const summons = new Map();
const squads = new Map();
const combatEvents = [];
const dynamicGrid = new SpatialGrid(420);

// ---------------------------------------------------------------------------
// Accounts: signup / login with salted password hashes and saved progress.
// Accounts live in data/accounts.json; guests play without saving.
// ---------------------------------------------------------------------------

const DATA_DIR = path.join(__dirname, 'data');
const ACCOUNTS_FILE = process.env.BLOOM_DATA_FILE || path.join(DATA_DIR, 'accounts.json');

function loadAccounts() {
  try {
    const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.byName) return parsed;
  } catch (_) { /* first run: no accounts file yet */ }
  return { byName: {} };
}

const accounts = loadAccounts();

// One-time migration (save v1 -> v2): remove the free starter Blade samples that
// older saves were given at signup. Blades looted/crafted later are unaffected.
(function migrateStarterBladeSamples() {
  const sampleIds = new Set([
    'groveblade', 'solarblade', 'frostblade', 'tideblade',
    'emberblade', 'voidblade', 'crystalblade', 'lunarblade'
  ]);
  let changed = false;
  for (const acct of Object.values(accounts.byName)) {
    const data = acct && acct.data;
    if (!data || typeof data !== 'object' || (data.v || 0) >= 2) continue;
    const strip = list => (Array.isArray(list) ? list.map(entry =>
      (entry && sampleIds.has(entry.id) && (entry.r || 0) === 0) ? null : entry) : list);
    data.active = strip(data.active);
    data.reserve = strip(data.reserve);
    data.v = 2;
    changed = true;
  }
  if (changed) flushAccounts();
})();
let nextAccountSaveAt = 12;

function flushAccounts() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tempFile = ACCOUNTS_FILE + '.tmp';
    fs.writeFileSync(tempFile, JSON.stringify(accounts, null, 2));
    fs.renameSync(tempFile, ACCOUNTS_FILE);
  } catch (err) {
    console.error('Failed to save accounts:', err.message);
  }
}

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(String(password), salt, 120000, 64, 'sha512').toString('hex');
}

function makeToken() { return crypto.randomBytes(24).toString('hex'); }

function accountKey(name) { return String(name || '').trim().toLowerCase(); }

function petalToSave(petal) {
  if (!petal) return null;
  return {
    id: petal.petalId,
    r: petal.rarityIndex,
    hp: petal.maxHp > 0 ? Math.round((petal.hp / petal.maxHp) * 1000) / 1000 : 1
  };
}

function serializePlayerSave(player) {
  let lastReserve = -1;
  player.reserve.forEach((petal, index) => { if (petal) lastReserve = index; });
  return {
    v: 2,
    color: player.color,
    level: player.level,
    xp: player.xp,
    totalXp: player.totalXp,
    hpRatio: player.maxHp > 0 ? Math.round((player.hp / player.maxHp) * 1000) / 1000 : 1,
    kills: player.kills,
    deaths: player.deaths,
    bossKills: player.bossKills,
    craftLuck: player.craftLuck,
    selected: player.selected,
    active: player.active.map(petalToSave),
    reserve: player.reserve.slice(0, lastReserve + 1).map(petalToSave)
  };
}

function savePlayerData(player) {
  if (!player.accountName) return;
  const acct = accounts.byName[player.accountName];
  if (!acct) return;
  acct.data = serializePlayerSave(player);
  acct.updatedAt = Date.now();
}

function applySaveData(player, save) {
  if (!save || typeof save !== 'object') return;
  if (typeof save.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(save.color)) player.color = save.color.toLowerCase();
  player.level = clamp(Math.round(save.level || 1), 1, 100);
  player.xp = Math.max(0, Math.round(save.xp || 0));
  player.totalXp = Math.max(0, Math.round(save.totalXp || 0));
  player.xpNext = B.xpForLevel(player.level);
  if (player.xp >= player.xpNext) player.xp = player.xpNext - 1;
  player.kills = Math.max(0, Math.round(save.kills || 0));
  player.deaths = Math.max(0, Math.round(save.deaths || 0));
  player.bossKills = Math.max(0, Math.round(save.bossKills || 0));
  player.craftLuck = clamp(Number(save.craftLuck) || 0, 0, B.CRAFTING.MAX_LUCK);
  player.selected = clamp(Math.round(save.selected || 0), 0, 9);
  const revive = (entry) => {
    if (!entry || !B.PETAL_BY_ID[entry.id]) return null;
    const instance = makePetalInstance(entry.id, clamp(Math.round(entry.r || 0), 0, 7));
    const ratio = clamp(Number(entry.hp === undefined ? 1 : entry.hp), 0.05, 1);
    instance.hp = Math.round(instance.maxHp * ratio * 10) / 10;
    return instance;
  };
  if (Array.isArray(save.active) || Array.isArray(save.reserve)) {
    player.active = new Array(B.PLAYER.INVENTORY_ACTIVE).fill(null);
    player.reserve = new Array(B.PLAYER.INVENTORY_RESERVE).fill(null);
    (save.active || []).slice(0, B.PLAYER.INVENTORY_ACTIVE).forEach((entry, index) => { player.active[index] = revive(entry); });
    (save.reserve || []).slice(0, B.PLAYER.INVENTORY_RESERVE).forEach((entry, index) => { player.reserve[index] = revive(entry); });
  }
}

let nextEntity = 1;
let worldTime = 0;
let tickNumber = 0;
let nextSquadCode = 1;
let nextBossAt = 28;
let nextSuperAt = 50;
let activeSuper = null;
let spawnAccumulator = 0;
let bossListAccumulator = 0;
let leaderboardAccumulator = 0;
let botSquadAccumulator = 0;
let bossList = [];
let lastBossSpawn = 0;
let alivePlayersCache = null;
const perfTotals = { ticks: 0, players: 0, mobAI: 0, separate: 0, spawners: 0, collisions: 0, projectilesEffects: 0, snapshots: 0, total: 0 };

function nextId(prefix) { return prefix + (nextEntity++); }
function randomRange(min, max) { return min + Math.random() * (max - min); }
function pick(array) { return array[Math.floor(Math.random() * array.length)]; }
function clamp(v, min, max) { return B.clamp(v, min, max); }
function dist2(ax, ay, bx, by) { return B.distanceSq(ax, ay, bx, by); }

for (const wall of worldStatics.walls) {
  wall.id = nextId('s');
  wall.kind = 'wall';
  staticGrid.insertAABB(wall, wall.x, wall.y, wall.x + wall.w, wall.y + wall.h);
}
for (const circle of worldStatics.circles) {
  circle.id = nextId('s');
  circle.kind = 'circle';
  staticGrid.insert(circle, circle.x, circle.y, circle.r);
}
for (const hazard of worldStatics.hazards) {
  hazard.id = nextId('s');
  hazard.kind = 'hazard';
  staticGrid.insert(hazard, hazard.x, hazard.y, hazard.r);
}

function nearbyStatics(x, y, radius) {
  return staticGrid.queryCircle(x, y, radius);
}

function circleRectOverlap(cx, cy, radius, rect) {
  const nx = clamp(cx, rect.x, rect.x + rect.w);
  const ny = clamp(cy, rect.y, rect.y + rect.h);
  return dist2(cx, cy, nx, ny) < radius * radius;
}

function resolveCircleRect(entity, radius, rect) {
  const nx = clamp(entity.x, rect.x, rect.x + rect.w);
  const ny = clamp(entity.y, rect.y, rect.y + rect.h);
  let dx = entity.x - nx;
  let dy = entity.y - ny;
  let d2 = dx * dx + dy * dy;
  if (d2 >= radius * radius) return false;
  if (d2 < 0.000001) {
    const left = entity.x - rect.x;
    const right = rect.x + rect.w - entity.x;
    const top = entity.y - rect.y;
    const bottom = rect.y + rect.h - entity.y;
    const min = Math.min(left, right, top, bottom);
    if (min === left) { dx = -1; dy = 0; }
    else if (min === right) { dx = 1; dy = 0; }
    else if (min === top) { dx = 0; dy = -1; }
    else { dx = 0; dy = 1; }
    d2 = 1;
  }
  const d = Math.sqrt(d2);
  const push = radius - d;
  entity.x += (dx / d) * push;
  entity.y += (dy / d) * push;
  if (entity.vx !== undefined) {
    const dot = entity.vx * (dx / d) + entity.vy * (dy / d);
    if (dot < 0) { entity.vx -= dot * (dx / d); entity.vy -= dot * (dy / d); }
  }
  return true;
}

function resolveStaticCollisions(entity, radius) {
  const items = nearbyStatics(entity.x, entity.y, radius + 2);
  for (const item of items) {
    if (item.kind === 'wall') resolveCircleRect(entity, radius, item);
  }
  for (const item of items) {
    if (item.kind !== 'circle') continue;
    let dx = entity.x - item.x;
    let dy = entity.y - item.y;
    let d = Math.hypot(dx, dy);
    const min = radius + item.r;
    if (d >= min) continue;
    if (d < 0.001) { dx = 0; dy = -1; d = 1; }
    entity.x += (dx / d) * (min - d);
    entity.y += (dy / d) * (min - d);
    if (entity.vx !== undefined) {
      const dot = entity.vx * (dx / d) + entity.vy * (dy / d);
      if (dot < 0) { entity.vx -= dot * (dx / d); entity.vy -= dot * (dy / d); }
    }
  }
  entity.x = clamp(entity.x, radius, B.WORLD.SIZE - radius);
  entity.y = clamp(entity.y, radius, B.WORLD.SIZE - radius);
}

function isPositionFree(x, y, radius) {
  if (x < radius || y < radius || x > B.WORLD.SIZE - radius || y > B.WORLD.SIZE - radius) return false;
  const items = nearbyStatics(x, y, radius + 2);
  for (const item of items) {
    if (item.kind === 'wall' && circleRectOverlap(x, y, radius, item)) return false;
    if (item.kind === 'circle' && dist2(x, y, item.x, item.y) < (radius + item.r) ** 2) return false;
  }
  return true;
}

function terrainAt(x, y) {
  const items = nearbyStatics(x, y, 420);
  let speedFactor = B.getBiomeInfo(x, y).speed;
  let pushX = 0;
  let pushY = 0;
  let acidDps = 0;
  let mud = false;
  for (const item of items) {
    if (item.kind !== 'hazard') continue;
    if (dist2(x, y, item.x, item.y) > item.r * item.r) continue;
    if (item.type === 'mud') { speedFactor *= item.strength; mud = true; }
    else if (item.type === 'ice') speedFactor *= item.strength;
    else if (item.type === 'quicksand') speedFactor *= item.strength;
    else if (item.type === 'spikes') { speedFactor *= 0.8; acidDps += item.strength; }
    else if (item.type === 'lava') acidDps += item.strength;
    else if (item.type === 'acid') acidDps += item.strength;
    else if (item.type === 'gravity') {
      const dx = item.x - x;
      const dy = item.y - y;
      const d = Math.hypot(dx, dy) || 1;
      pushX += (dx / d) * item.strength;
      pushY += (dy / d) * item.strength;
    }
    else if (item.type === 'current' || item.type === 'wind') {
      pushX += item.dirX * item.strength;
      pushY += item.dirY * item.strength;
    }
  }
  return { speedFactor, pushX, pushY, acidDps, mud };
}

function usePortal(player, portal) {
  player.x = portal.destX;
  player.y = portal.destY;
  player.vx = 0;
  player.vy = 0;
  player.portalCooldownUntil = worldTime + 2.5;
  player.portalWarnAt = 0;
  pushEvent('portal', portal.x, portal.y, null, 'PORTAL', portal.color || '#7ff2d8');
  pushEvent('portal', portal.destX, portal.destY, null, portal.label, portal.color || '#7ff2d8');
  const socket = io.sockets.sockets.get(player.socketId);
  if (socket) socket.emit('toast', { text: 'Portal to ' + portal.label + '!', color: portal.color || '#7ff2d8' });
}

function checkPortals(player) {
  if (!player.alive || (player.portalCooldownUntil || 0) > worldTime) return;
  for (const portal of B.PORTALS) {
    if (dist2(player.x, player.y, portal.x, portal.y) < (portal.r * 0.62) ** 2) {
      usePortal(player, portal);
      return;
    }
  }
}

function botTravelTo(bot, tx, ty) {
  const portal = B.PORTALS.find(p => p.destBiome === B.getBiomeAt(tx, ty)) ||
    B.PORTALS.find(p => p.destBiome === 'garden');
  if (portal) pushEvent('portal', portal.x, portal.y, null, 'PORTAL', portal.color);
  bot.x = clamp(tx + randomRange(-260, 260), 120, B.WORLD.SIZE - 120);
  bot.y = clamp(ty + randomRange(-260, 260), 120, B.WORLD.SIZE - 120);
  bot.vx = 0;
  bot.vy = 0;
  bot.portalCooldownUntil = worldTime + 2.5;
  bot.travelCooldownUntil = worldTime + 12;
  pushEvent('portal', bot.x, bot.y, null, 'BOT ARRIVES', '#7ff2d8');
}

function pushEvent(type, x, y, amount, text, color) {
  combatEvents.push({
    type, x: Math.round(x), y: Math.round(y),
    amount: amount === undefined ? null : Math.round(amount * 10) / 10,
    text: text || '', color: color || ''
  });
  if (combatEvents.length > 400) combatEvents.splice(0, combatEvents.length - 400);
}

// ---------------------------------------------------------------------------
// Inventory helpers
// ---------------------------------------------------------------------------

function makePetalInstance(petalId, rarityIndex) {
  const data = B.getPetalStats(petalId, rarityIndex);
  return {
    uid: nextId('i'),
    petalId,
    rarityIndex,
    hp: data.stats.durability,
    maxHp: data.stats.durability,
    brokenUntil: 0,
    abilityTimer: Math.random() * 0.4,
    tickTimer: 0,
    absorbTimer: 0,
    hitCooldowns: new Map()
  };
}

function createPlayer(socket, name, color, saveData = null) {
  const spawnAngle = Math.random() * Math.PI * 2;
  const spawnDistance = 40 + Math.random() * 130;
  const player = {
    id: nextId('p'),
    socketId: socket.id,
    name,
    color,
    x: B.WORLD.SPAWN_X + Math.cos(spawnAngle) * spawnDistance,
    y: B.WORLD.SPAWN_Y + Math.sin(spawnAngle) * spawnDistance,
    vx: 0, vy: 0, angle: 0, aimAngle: 0,
    input: { moveX: 0, moveY: 0, attack: false, defense: false },
    viewW: 1600, viewH: 900,
    hp: B.PLAYER.BASE_HP,
    maxHp: B.PLAYER.BASE_HP,
    shield: 0,
    level: 1,
    xp: 0,
    xpNext: B.xpForLevel(1),
    totalXp: 0,
    alive: true,
    respawnAt: 0,
    invulnUntil: worldTime + 3,
    lastDamageTime: -99,
    attack: false,
    defense: false,
    wasAttack: false,
    wasDefense: false,
    petalAngle: Math.random() * Math.PI * 2,
    orbitDirection: 1,
    active: new Array(B.PLAYER.INVENTORY_ACTIVE).fill(null),
    reserve: new Array(B.PLAYER.INVENTORY_RESERVE).fill(null),
    selected: 0,
    accountName: null,
    squadId: null,
    kills: 0,
    deaths: 0,
    bossKills: 0,
    craftLuck: 0,
    spongeStored: 0,
    acidAccumulator: 0,
    burnUntil: 0,
    burnDps: 0,
    poisonUntil: 0,
    poisonDps: 0,
    leechUntil: 0,
    leechDps: 0,
    regenAccumulator: 0,
    lastChat: -99,
    joinedAt: worldTime,
    mods: {},
    petalWorld: [],
    petalViews: [],
    lastMoveMagnitude: 0,
    stunUntil: 0
  };
  const starters = [
    ['basic', 0], ['leaf', 0], ['pea', 0],
    ['basic', 0], ['basic', 0], ['basic', 0], ['basic', 0], ['rose', 0]
  ];
  starters.forEach(([id, rarity], index) => {
    const petal = makePetalInstance(id, rarity);
    if (index < 3) player.active[index] = petal;
    else player.reserve[index - 3] = petal;
  });
  players.set(player.id, player);
  if (saveData) applySaveData(player, saveData);
  recalcPlayer(player);
  player.hp = saveData && Number.isFinite(saveData.hpRatio)
    ? Math.round(player.maxHp * clamp(saveData.hpRatio, 0.05, 1) * 10) / 10
    : player.maxHp;
  return player;
}

function allPetals(player) {
  return player.active.concat(player.reserve).filter(Boolean);
}

function findPetal(player, uid) {
  for (let i = 0; i < player.active.length; i++) {
    if (player.active[i] && player.active[i].uid === uid) return { petal: player.active[i], row: 'active', index: i };
  }
  for (let i = 0; i < player.reserve.length; i++) {
    if (player.reserve[i] && player.reserve[i].uid === uid) return { petal: player.reserve[i], row: 'reserve', index: i };
  }
  return null;
}

function removePetalAt(player, row, index) {
  if (row === 'active') player.active[index] = null;
  else player.reserve[index] = null;
}

function addPetalToInventory(player, petalId, rarityIndex) {
  if (!B.PETAL_BY_ID[petalId]) return false;
  const petal = makePetalInstance(petalId, rarityIndex);
  for (let i = 0; i < player.reserve.length; i++) {
    if (!player.reserve[i]) { player.reserve[i] = petal; return true; }
  }
  const unlocked = B.getUnlockedSlots(player.level);
  for (let i = 0; i < unlocked; i++) {
    if (!player.active[i]) { player.active[i] = petal; return true; }
  }
  return false;
}

function serializePetal(petal) {
  if (!petal) return null;
  return {
    uid: petal.uid,
    petalId: petal.petalId,
    rarity: petal.rarityIndex,
    hp: Math.max(0, Math.round(petal.hp * 10) / 10),
    maxHp: Math.round(petal.maxHp * 10) / 10,
    broken: petal.hp <= 0,
    reloadRemaining: petal.brokenUntil > worldTime ? Math.max(0, petal.brokenUntil - worldTime) : 0
  };
}

function inventoryPayload(player) {
  return {
    active: player.active.map(serializePetal),
    reserve: player.reserve.map(serializePetal),
    selected: player.selected,
    unlocked: B.getUnlockedSlots(player.level),
    craftLuck: player.craftLuck
  };
}

function sendInventory(player) {
  const socket = io.sockets.sockets.get(player.socketId);
  if (socket) socket.emit('inventory', inventoryPayload(player));
}

function recalcPlayer(player) {
  const mods = {
    maxHpBonus: 0,
    moveSpeedPenalty: 0,
    armorPercent: 0,
    regen: 0,
    healingMultiplier: 1,
    orbitSpeedMultiplier: 1,
    reverseOrbit: false,
    counterRotate: false,
    pickupMultiplier: 1,
    fovMultiplier: 1,
    luck: 0,
    shieldMax: 0,
    shieldRecharge: 0,
    absorb: 0,
    reflect: 0,
    honeyAura: false,
    uraniumAura: false,
    lotus: false,
    sponge: false,
    root: false,
    starfish: false,
    attractionBonus: 0
  };
  for (const petal of player.active) {
    if (!petal || petal.hp <= 0) continue;
    const data = B.getPetalStats(petal.petalId, petal.rarityIndex);
    if (!data) continue;
    const s = data.stats;
    switch (petal.petalId) {
      case 'cactus': mods.maxHpBonus += s.maxHp; break;
      case 'heavy': mods.moveSpeedPenalty += s.moveSpeedPenalty || 0; break;
      case 'root': mods.root = true; break;
      case 'leaf': case 'starfish': mods.regen += s.regen || 0; break;
      case 'yucca': mods.regen += (s.regen || 0) * 0.35; break;
      case 'basil': mods.healingMultiplier += s.healingMultiplier || 0; break;
      case 'faster': mods.orbitSpeedMultiplier += s.orbitSpeedMultiplier || 0; break;
      case 'yinyang': mods.reverseOrbit = !mods.reverseOrbit; mods.counterRotate = true; break;
      case 'magnet': mods.pickupMultiplier += s.pickupMultiplier || 0; break;
      case 'antennae': mods.fovMultiplier += (s.fovMultiplier || 0); break;
      case 'card': mods.luck += s.luck || 0; break;
      case 'shell': mods.shieldMax += s.shield || 0; mods.shieldRecharge += s.shieldRecharge || 0; break;
      case 'sponge': mods.absorb += s.damageAbsorb || 0; break;
      case 'honey': mods.honeyAura = true; break;
      case 'uranium': mods.uraniumAura = true; break;
      case 'lotus': mods.lotus = true; break;
      case 'salt': mods.reflect += s.reflect || 0; break;
      case 'starfish': mods.starfish = true; break;
      case 'lentil': mods.attractionBonus += s.attraction || 0.55; break;
      default: {
        // Generic passive scaling for the 200 expansion petals (and any data-driven petal).
        if (s.maxHp) mods.maxHpBonus += s.maxHp;
        if (s.moveSpeedPenalty) mods.moveSpeedPenalty += s.moveSpeedPenalty;
        if (s.armor) mods.armorPercent += s.armor;
        if (s.regen) mods.regen += s.regen;
        if (s.healingMultiplier) mods.healingMultiplier += s.healingMultiplier;
        if (s.orbitSpeedMultiplier) mods.orbitSpeedMultiplier += s.orbitSpeedMultiplier;
        if (s.pickupMultiplier) mods.pickupMultiplier += (s.pickupMultiplier > 1 ? s.pickupMultiplier - 1 : s.pickupMultiplier);
        if (s.fovMultiplier) mods.fovMultiplier += s.fovMultiplier;
        if (s.luck) mods.luck += s.luck;
        if (s.shield) { mods.shieldMax += s.shield; mods.shieldRecharge += s.shieldRecharge || 0; }
        if (s.damageAbsorb) mods.absorb += s.damageAbsorb;
        if (s.reflect) mods.reflect += s.reflect;
        if (s.radiation) mods.uraniumAura = true;
        if (s.mobSlow) mods.honeyAura = true;
        break;
      }
    }
  }
  if (mods.root && Math.hypot(player.vx, player.vy) < 20 && player.lastMoveMagnitude < 0.1) {
    mods.armorPercent += 0.4;
    mods.rootActive = true;
  } else {
    mods.rootActive = false;
  }
  player.mods = mods;
  const newMax = B.PLAYER.BASE_HP + (player.level - 1) * B.PLAYER.HP_PER_LEVEL + mods.maxHpBonus;
  if (newMax > player.maxHp && player.hp > 0) player.hp += newMax - player.maxHp;
  player.maxHp = newMax;
  player.hp = clamp(player.hp, 0, player.maxHp);
  player.shield = Math.min(player.shield, mods.shieldMax);
}

function addXp(player, amount, options = {}) {
  if (!player.alive || amount <= 0) return;
  const value = Math.max(0, Math.round(amount));
  player.xp += value;
  player.totalXp += value;
  let leveled = false;
  while (player.xp >= player.xpNext) {
    player.xp -= player.xpNext;
    player.level++;
    player.xpNext = B.xpForLevel(player.level);
    player.hp = player.maxHp;
    leveled = true;
    pushEvent('level', player.x, player.y, null, 'LEVEL ' + player.level, '#ffe65d');
    sendInventory(player);
  }
  if (leveled) {
    const socket = io.sockets.sockets.get(player.socketId);
    if (socket) socket.emit('levelUp', { level: player.level, unlocked: B.getUnlockedSlots(player.level) });
    recalcPlayer(player);
  }
  if (!options.noShare && player.squadId) {
    const squad = squads.get(player.squadId);
    if (squad) {
      for (const memberId of squad.members) {
        const member = players.get(memberId);
        if (!member || member === player || !member.alive) continue;
        if (B.distance(member.x, member.y, player.x, player.y) <= B.PLAYER.XP_SHARE_RANGE) {
          addXp(member, value * 0.5, { noShare: true });
        }
      }
    }
  }
}

function healPlayer(player, amount, source) {
  if (!player.alive || amount <= 0) return 0;
  const final = amount * (player.mods.healingMultiplier || 1);
  const before = player.hp;
  player.hp = Math.min(player.maxHp, player.hp + final);
  const healed = player.hp - before;
  if (healed > 0.2) pushEvent('heal', player.x, player.y, healed, '', '#7eef6d');
  return healed;
}

// ---------------------------------------------------------------------------
// Mob creation, segmented chains and spawning
// ---------------------------------------------------------------------------

function createMob(defId, x, y, rarityIndex, options = {}) {
  const def = B.MOB_BY_ID[defId];
  if (!def) return null;
  const stats = B.getMobStats(defId, rarityIndex);
  const id = nextId('m');
  const angle = Math.random() * Math.PI * 2;
  const mob = {
    id,
    defId,
    def,
    rarityIndex,
    rarity: B.getRarity(rarityIndex),
    x, y,
    spawnX: x, spawnY: y,
    vx: 0, vy: 0,
    angle,
    facing: angle,
    hp: stats.hp,
    maxHp: stats.hp,
    damage: stats.damage,
    speed: stats.speed,
    radius: stats.radius,
    armor: stats.armor,
    xp: stats.xp,
    regen: stats.regen,
    state: 'wander',
    stateTimer: randomRange(0, 2),
    abilityTimer: randomRange(0.8, 2.4),
    attackCooldown: 0,
    summonTimer: randomRange(2, 5),
    contactTimer: 0,
    targetId: null,
    provoked: false,
    dead: false,
    lastDamaged: -99,
    slowUntil: 0,
    slowFactor: 1,
    chillUntil: 0,
    burnUntil: 0,
    burnDps: 0,
    poisonUntil: 0,
    poisonDps: 0,
    armorShredUntil: 0,
    boss: !!def.boss,
    biome: B.getBiomeAt(x, y),
    damageBy: {},
    initialMaxHp: stats.hp,
    segments: null,
    expandedUntil: 0,
    closed: false,
    latchedPlayer: null,
    spawnCooldown: 0,
    hiddenTriggered: false
  };
  if (def.segmented && !options.noSegments) {
    const count = def.segmentCount || 7;
    const spacing = def.segmentSpacing || 23;
    mob.segments = [];
    for (let i = 0; i < count; i++) {
      const segHp = stats.hp * (i === 0 ? 1.25 : 1);
      mob.segments.push({
        x: x - Math.cos(angle) * spacing * i,
        y: y - Math.sin(angle) * spacing * i,
        hp: segHp,
        maxHp: segHp,
        angle
      });
    }
    refreshMobTotals(mob);
  }
  mob.initialMaxHp = mob.maxHp;
  mobs.set(id, mob);
  return mob;
}

function refreshMobTotals(mob) {
  if (!mob.segments) return;
  let hp = 0;
  let maxHp = 0;
  for (const segment of mob.segments) { hp += Math.max(0, segment.hp); maxHp += segment.maxHp; }
  mob.hp = hp;
  mob.maxHp = maxHp;
  if (mob.segments.length) { mob.x = mob.segments[0].x; mob.y = mob.segments[0].y; }
}

function spawnMob(defId, x, y, rarityIndex, options = {}) {
  if (!isPositionFree(x, y, 28)) return null;
  return createMob(defId, x, y, rarityIndex, options);
}

function nearestPlayer(x, y, range, includeDead = false) {
  let best = null;
  let bestD2 = range === Infinity ? Infinity : range * range;
  const list = alivePlayersCache || players.values();
  for (const player of list) {
    if (!includeDead && !player.alive) continue;
    const d2 = dist2(x, y, player.x, player.y);
    if (d2 < bestD2) { bestD2 = d2; best = player; }
  }
  return best;
}

function spawnMobsNearPlayer(player) {
  if (!player.alive) return;
  let nearby = 0;
  for (const entity of dynamicGrid.queryCircle(player.x, player.y, 1500)) {
    if (entity._netType === 'mob' && !entity.dead && !entity.boss) nearby++;
  }
  if (nearby >= 110 || mobs.size >= B.SPAWNING.MAX_MOBS) return;
  for (let attempt = 0; attempt < 12; attempt++) {
    const angle = Math.random() * Math.PI * 2;
    const minDistance = player.level < 4 ? 480 : B.SPAWNING.MIN_PLAYER_DISTANCE;
    const distance = randomRange(minDistance, B.SPAWNING.MAX_PLAYER_DISTANCE);
    const x = clamp(player.x + Math.cos(angle) * distance, 80, B.WORLD.SIZE - 80);
    const y = clamp(player.y + Math.sin(angle) * distance, 80, B.WORLD.SIZE - 80);
    if (B.distanceSq(x, y, B.WORLD.CENTER, B.WORLD.CENTER) < (B.WORLD.SAFE_RADIUS * 0.62) ** 2) continue;
    const biome = B.getBiomeAt(x, y);
    const candidates = B.SPAWNABLE_MOBS.filter(mob => mob.biome === biome && !mob.boss);
    if (!candidates.length) continue;
    const weighted = [];
    for (const mob of candidates) {
      const weight = Math.max(1, Math.round(10 / Math.pow(mob.tier || 1, 1.35)));
      for (let i = 0; i < weight; i++) weighted.push(mob);
    }
    const chosen = pick(weighted);
    // Zone difficulty is law: Garden spawns Commons, Crystal spawns Mythics,
    // Ultras and Supers. The biome range replaces the old distance caps.
    let rarity = B.rollBiomeRarity(biome, Math.random);
    const biomeInfo = B.BIOMES[biome];
    if (biomeInfo.difficulty <= 1 && player.level < 4) rarity = Math.min(rarity, 1);
    if (!isPositionFree(x, y, 32)) continue;
    spawnMob(chosen.id, x, y, rarity);
    return;
  }
}

function bossRarityFor(def) {
  const difficulty = B.BIOMES[def.biome].difficulty;
  if (difficulty >= 8) return Math.random() < 0.45 ? 7 : 6;
  if (difficulty >= 6) return Math.random() < 0.25 ? 7 : Math.random() < 0.7 ? 6 : 5;
  if (difficulty >= 4) return Math.random() < 0.5 ? 6 : 5;
  return Math.random() < 0.3 ? 6 : 5;
}

function spawnBossAt(def, rarityIndex) {
  let x = B.BIOMES[def.biome].center.x + randomRange(-2200, 2200);
  let y = B.BIOMES[def.biome].center.y + randomRange(-2200, 2200);
  x = clamp(x, 200, B.WORLD.SIZE - 200);
  y = clamp(y, 200, B.WORLD.SIZE - 200);
  if (!isPositionFree(x, y, 80)) {
    x = B.BIOMES[def.biome].center.x;
    y = B.BIOMES[def.biome].center.y;
  }
  return spawnMob(def.id, x, y, rarityIndex);
}

function announceBoss(mob) {
  const rarity = B.getRarity(mob.rarityIndex);
  const article = /^[AEIOU]/i.test(rarity.name) ? 'An' : 'A';
  announce(`${article} ${rarity.name} ${mob.def.name} has spawned in the ${B.BIOMES[mob.def.biome].name}! Deal 10% of its health to earn boss loot!`, rarity.color);
}

function spawnBoss() {
  if (!players.size) return;
  const aliveBosses = [...mobs.values()].filter(mob => mob.boss && mob.rarityIndex >= 6);
  if (aliveBosses.length >= B.SPAWNING.MAX_BOSSES) return;
  const bossDef = pick(B.BOSS_MOBS);
  const mob = spawnBossAt(bossDef, bossRarityFor(bossDef));
  if (!mob) return;
  lastBossSpawn = worldTime;
  announceBoss(mob);
}

function spawnSuperBoss() {
  if (activeSuper && mobs.has(activeSuper.id)) return;
  const hardPool = B.BOSS_MOBS.filter(def => B.BIOMES[def.biome].difficulty >= 6);
  const def = pick(hardPool.length ? hardPool : B.BOSS_MOBS);
  const mob = spawnBossAt(def, 7);
  if (!mob) return;
  activeSuper = mob;
  announceBoss(mob);
  announce(`SUPER BOSS EVENT: everyone with strong petals is racing to the ${B.BIOMES[def.biome].name} through the portals!`, '#2bffa3');
}

function distributeBossLoot(mob) {
  if (!mob.boss || mob.rarityIndex < 6) return;
  const threshold = (mob.initialMaxHp || mob.maxHp) * B.SUPER_LOOT.CONTRIBUTION_SHARE;
  const dropPool = (mob.def.drops || []).filter(id => B.PETAL_BY_ID[id]);
  const anyBiomePool = Object.values(B.PETAL_BY_ID);
  for (const [playerId, damage] of Object.entries(mob.damageBy || {})) {
    if (damage < threshold) continue;
    const player = players.get(playerId);
    if (!player) continue;
    const petalId = dropPool.length ? pick(dropPool) : pick(anyBiomePool).id;
    const rarityIndex = mob.rarityIndex;
    const added = addPetalToInventory(player, petalId, rarityIndex);
    if (!added) {
      spawnPickup('petal', mob.x + randomRange(-30, 30), mob.y + randomRange(-30, 30), { petalId, rarityIndex, ownerId: player.id, squadId: player.squadId });
    }
    const defName = B.PETAL_BY_ID[petalId].name;
    const socket = io.sockets.sockets.get(player.socketId);
    const pct = Math.round((damage / (mob.initialMaxHp || mob.maxHp)) * 100);
    if (socket) socket.emit('toast', {
      text: `10%+ boss loot! You dealt ${pct}% and received ${B.getRarity(rarityIndex).name} ${defName}.`,
      color: B.getRarity(rarityIndex).color
    });
    announce(`${player.name} dealt ${pct}% to the ${mob.rarity.name} ${mob.def.name} and looted ${B.getRarity(rarityIndex).name} ${defName}!`, B.getRarity(rarityIndex).color);
  }
}

function removeMobSegment(mob, index, killer) {
  if (!mob.segments || !mob.segments[index]) return;
  const segment = mob.segments[index];
  pushEvent('shatter', segment.x, segment.y, null, 'SEGMENT LOST', B.getRarity(mob.rarityIndex).color);
  const wasHead = index === 0;
  const hadTail = index < mob.segments.length - 1;
  const original = mob.segments;
  const left = original.slice(0, index);
  const right = original.slice(index + 1);
  if (left.length && right.length) {
    mob.segments = left;
    const child = createMob(mob.defId, right[0].x, right[0].y, mob.rarityIndex, { noSegments: true });
    if (child) {
      child.segments = right.map(seg => ({ x: seg.x, y: seg.y, hp: seg.hp, maxHp: seg.maxHp, angle: seg.angle }));
      child.state = mob.state;
      child.provoked = true;
      child.targetId = mob.targetId;
      refreshMobTotals(child);
      child.initialMaxHp = child.maxHp;
      child.damageBy = {}; // split chains earn their own contribution ledger
    }
  } else {
    mob.segments = left.length ? left : right;
  }
  if (!mob.segments.length) {
    killMob(mob, killer);
    return;
  }
  if (wasHead) {
    mob.x = mob.segments[0].x;
    mob.y = mob.segments[0].y;
  }
  refreshMobTotals(mob);
}

function findHitSegment(mob, x, y, radius) {
  if (!mob.segments) return 0;
  const segRadius = mob.radius * 0.62;
  let best = -1;
  let bestD = (radius + segRadius) ** 2;
  for (let i = 0; i < mob.segments.length; i++) {
    const d = dist2(x, y, mob.segments[i].x, mob.segments[i].y);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Loot
// ---------------------------------------------------------------------------

function spawnPickup(type, x, y, data) {
  const owner = data.ownerId ? players.get(data.ownerId) : null;
  const pickup = {
    id: nextId('k'),
    type,
    x, y,
    vx: randomRange(-35, 35),
    vy: randomRange(-35, 35),
    ttl: type === 'xp' ? 150 : 180,
    value: data.value || 0,
    petalId: data.petalId || null,
    rarityIndex: data.rarityIndex || 0,
    ownerId: data.ownerId || null,
    squadId: data.squadId || (owner ? owner.squadId : null),
    spawnTime: worldTime
  };
  pickups.set(pickup.id, pickup);
  return pickup;
}

// Loot is personal: only the player who earned it (and their current squadmates)
// can see or collect a drop. Nobody else even gets it in their snapshot.
function canSeePickup(player, pickup) {
  if (!pickup.ownerId) return true;
  if (player.id === pickup.ownerId) return true;
  const owner = players.get(pickup.ownerId);
  const ownerSquadId = owner ? owner.squadId : pickup.squadId;
  return !!(player.squadId && ownerSquadId && player.squadId === ownerSquadId);
}

function lootOwnerForMob(mob, killer) {
  if (killer && players.has(killer.id)) return killer;
  if (mob.targetId && players.has(mob.targetId)) return players.get(mob.targetId);
  let best = null;
  let bestDamage = 0;
  for (const [playerId, damage] of Object.entries(mob.damageBy || {})) {
    if (damage > bestDamage) { bestDamage = damage; best = players.get(playerId) || null; }
  }
  return best;
}

function spawnLoot(mob, killer) {
  const rarity = mob.rarityIndex;
  const isBoss = mob.boss;
  const looter = lootOwnerForMob(mob, killer);
  const lootData = looter ? { ownerId: looter.id, squadId: looter.squadId } : {};
  const xpValue = Math.max(1, Math.round(mob.xp));
  const gemCount = isBoss ? 8 : rarity >= 4 ? 3 : rarity >= 2 ? 2 : 1;
  for (let i = 0; i < gemCount; i++) {
    spawnPickup('xp', mob.x + randomRange(-22, 22), mob.y + randomRange(-22, 22), { ...lootData, value: Math.max(1, Math.round(xpValue / gemCount)) });
  }
  const luck = killer && killer.mods ? killer.mods.luck : 0;
  // Every kill drops loot petals you can walk over and pick up. Bosses drop more,
  // lucky creatures drop better, and hard-zone creatures drop rarer petals.
  let drops = (mob.def.drops || []).filter(id => B.PETAL_BY_ID[id]);
  if (!drops.length) drops = Object.values(B.PETAL_BY_ID).filter(p => p.biome === mob.def.biome).map(p => p.id);
  if (!drops.length) drops = Object.keys(B.PETAL_BY_ID);
  // Every biome also drops its own petal family, so travelling the world fills
  // your backpack with that biome's petals - not just the Garden set.
  const biomeFamily = B.PETALS.filter(p => p.biome === mob.def.biome).map(p => p.id);
  if (biomeFamily.length) drops = [...new Set(drops.concat(biomeFamily))];
  const biomeRange = B.getBiomeRarityRange(mob.def.biome || mob.biome);
  const baseCount = isBoss ? Math.min(4, 2 + Math.floor(rarity / 3)) : 1;
  const count = baseCount + (Math.random() < 0.22 + luck * 0.5 ? 1 : 0) + (isBoss && rarity >= 6 ? 1 : 0);
  for (let i = 0; i < count; i++) {
    let dropRarity = rarity;
    if (!isBoss && Math.random() < 0.42) dropRarity--;
    if (Math.random() < luck * 0.45) dropRarity++;
    if (Math.random() < 0.04) dropRarity++;
    dropRarity = clamp(dropRarity, biomeRange[0] === 0 ? 0 : Math.max(0, biomeRange[0] - 1), 7);
    if (!isBoss) dropRarity = Math.min(dropRarity, biomeRange[1] + (Math.random() < 0.08 ? 1 : 0));
    spawnPickup('petal', mob.x + randomRange(-26, 26), mob.y + randomRange(-26, 26), {
      ...lootData,
      petalId: pick(drops),
      rarityIndex: clamp(dropRarity, 0, 7)
    });
  }
}

// ---------------------------------------------------------------------------
// Damage, death and status effects
// ---------------------------------------------------------------------------

function damagePlayer(player, amount, source, options = {}) {
  if (!player.alive || amount <= 0) return 0;
  if (!options.ignoreInvulnerability && worldTime < player.invulnUntil && !options.dot) return 0;
  if (source && source.type === 'player') {
    const attacker = source.entity;
    if (!attacker || attacker === player) return 0;
    if (attacker.isBot || player.isBot) return 0; // no PvP between bots and players, ever
    if (attacker.squadId && attacker.squadId === player.squadId) return 0;
    if (!B.BIOMES[B.getBiomeAt(player.x, player.y)].pvp) return 0;
  }
  let remaining = amount;
  if (options.type === 'acid' || options.type === 'poison') {
    if (player.mods.lotus) remaining *= 0.15;
  }
  if (player.mods.sponge && options.type !== 'dot') {
    const absorbed = remaining * Math.min(0.3, player.mods.absorb);
    remaining -= absorbed;
    player.spongeStored += absorbed;
  }
  if (player.mods.armorPercent > 0) remaining *= (1 - Math.min(0.75, player.mods.armorPercent));
  if (player.shield > 0) {
    const absorbed = Math.min(player.shield, remaining);
    player.shield -= absorbed;
    remaining -= absorbed;
  }
  const before = player.hp;
  player.hp = Math.max(0, player.hp - remaining);
  const lost = before - player.hp;
  if (lost > 0.1) {
    if (!options.dot || Math.random() < 0.08) pushEvent('damage', player.x, player.y, lost, '', '#ff5c5c');
    player.lastDamageTime = worldTime;
  }
  if (!options.dot) player.invulnUntil = worldTime + B.PLAYER.INVULN_TIME;
  if (source && source.entity) {
    const attacker = source.entity;
    if (options.type !== 'dot') {
      if (player.mods.reflect && source.type === 'mob' && attacker && attacker.id) {
        applyTrueDamageToMob(attacker, lost * player.mods.reflect, player, attacker.x, attacker.y);
      } else if (player.mods.reflect && source.type === 'player' && attacker && attacker !== player) {
        damagePlayer(attacker, lost * player.mods.reflect, { type: 'environment' }, { type: 'reflect', ignoreInvulnerability: true });
      }
      const cactus = player.active.find(p => p && p.petalId === 'cactus' && p.hp > 0);
      if (cactus && attacker && attacker.id) {
        const stats = B.getPetalStats('cactus', cactus.rarityIndex).stats;
        applyTrueDamageToMob(attacker, stats.thorns, player, attacker.x, attacker.y);
      }
    }
  }
  if (player.hp <= 0) killPlayer(player, source);
  return lost;
}

function applyTrueDamageToMob(mob, amount, sourcePlayer, hitX, hitY) {
  if (!mob || mob.dead) return;
  damageMob(mob, amount, sourcePlayer, { hitX, hitY, trueDamage: true, noEffects: true });
}

function killPlayer(player, source) {
  if (!player.alive) return;
  player.alive = false;
  player.hp = 0;
  player.shield = 0;
  player.spongeStored = 0;
  player.respawnAt = worldTime + B.PLAYER.RESPAWN_TIME;
  player.deaths++;
  player.vx = 0; player.vy = 0;
  for (const [id, summon] of summons) if (summon.ownerId === player.id) summons.delete(id);
  pushEvent('death', player.x, player.y, null, player.name + ' fell', '#ff7b7b');
  const socket = io.sockets.sockets.get(player.socketId);
  if (socket) socket.emit('death', { respawnIn: B.PLAYER.RESPAWN_TIME, by: source && source.name ? source.name : null });
  if (source && source.type === 'player' && source.entity) {
    source.entity.kills++;
    if (!(source.entity.isBot || player.isBot)) {
      announce(`${source.entity.name} defeated ${player.name} in the ${B.BIOMES[B.getBiomeAt(player.x, player.y)].name}.`, '#ff8c8c');
    }
  }
}

function respawnPlayer(player) {
  player.alive = true;
  player.hp = player.maxHp;
  player.shield = 0;
  player.spongeStored = 0;
  player.burnUntil = 0;
  player.poisonUntil = 0;
  player.leechUntil = 0;
  if (player.isBot && player.homeX !== undefined) {
    player.x = clamp(player.homeX + randomRange(-180, 180), 160, B.WORLD.SIZE - 160);
    player.y = clamp(player.homeY + randomRange(-180, 180), 160, B.WORLD.SIZE - 160);
  } else {
    player.x = B.WORLD.SPAWN_X + randomRange(-90, 90);
    player.y = B.WORLD.SPAWN_Y + randomRange(-90, 90);
  }
  player.vx = 0; player.vy = 0;
  player.invulnUntil = worldTime + 2;
  for (const petal of allPetals(player)) {
    if (!petal) continue;
    const data = B.getPetalStats(petal.petalId, petal.rarityIndex);
    petal.hp = data.stats.durability;
    petal.maxHp = data.stats.durability;
    petal.brokenUntil = 0;
    petal.hitCooldowns.clear();
  }
  sendInventory(player);
  const socket = io.sockets.sockets.get(player.socketId);
  if (socket) socket.emit('respawned', { x: player.x, y: player.y });
}

function damageMob(mob, amount, sourcePlayer, options = {}) {
  if (!mob || mob.dead || amount <= 0) return 0;
  if (mob.defId === 'clam' && mob.closed) {
    pushEvent('block', mob.x, mob.y, null, 'BLOCKED', '#d6c9bc');
    return 0;
  }
  let armor = mob.armor;
  if (mob.armorShredUntil > worldTime) armor *= 0.7;
  if (options.armorPierce) armor *= (1 - options.armorPierce);
  armor = Math.max(0, armor);
  let final = options.trueDamage ? amount : amount * (100 / (100 + armor));  if (mob.defId === 'seaSponge' && options.projectile) final *= 0.35;
  mob.lastDamaged = worldTime;
  mob.provoked = true;
  if (sourcePlayer) {
    mob.targetId = sourcePlayer.id;
    const remainingHp = mob.segments ? Math.max(0, mob.hp) : Math.max(0, mob.hp);
    const credited = Math.min(final, Math.max(0.001, remainingHp));
    mob.damageBy[sourcePlayer.id] = (mob.damageBy[sourcePlayer.id] || 0) + credited;
  }
  const hitX = options.hitX === undefined ? mob.x : options.hitX;
  const hitY = options.hitY === undefined ? mob.y : options.hitY;

  if (mob.defId === 'pufferfish') mob.expandedUntil = worldTime + 4;
  if (mob.defId === 'firefly' && mob.abilityTimer <= 0) {
    mob.abilityTimer = 1.4;
    createEffect({
      type: 'bossRing', ownerType: 'mob', ownerId: mob.id, x: mob.x, y: mob.y,
      radius: 8, maxRadius: 90, life: 0.55, damage: mob.damage * 0.5, interval: 0.15, color: '#d9f26a'
    });
  }
  if (mob.defId === 'seaUrchin' && mob.abilityTimer <= 0) {
    mob.abilityTimer = 1.1;
    for (let i = 0; i < 8; i++) {
      const angle = (i / 8) * Math.PI * 2;
      createProjectile({
        ownerType: 'mob', ownerId: mob.id, x: mob.x, y: mob.y,
        vx: Math.cos(angle) * 250, vy: Math.sin(angle) * 250,
        radius: 5, damage: mob.damage * 0.55, life: 1.3, color: '#c273e0', type: 'spine'
      });
    }
  }

  if (mob.segments && mob.segments.length) {
    let segmentIndex = options.segmentIndex;
    if (segmentIndex === undefined || segmentIndex < 0) segmentIndex = findHitSegment(mob, hitX, hitY, options.hitRadius || 12);
    if (segmentIndex < 0) segmentIndex = 0;
    const segment = mob.segments[segmentIndex];
    if (!segment) return 0;
    segment.hp -= final;
    pushEvent('damage', hitX, hitY, final, '', '#ffe65d');
    if (segment.hp <= 0) removeMobSegment(mob, segmentIndex, sourcePlayer);
    else refreshMobTotals(mob);
    return final;
  }

  mob.hp -= final;
  pushEvent('damage', hitX, hitY, final, '', '#ffe65d');
  if (mob.hp <= 0) killMob(mob, sourcePlayer);
  return final;
}

function killMob(mob, killer, options = {}) {
  if (!mob || mob.dead) return;
  mob.dead = true;
  mobs.delete(mob.id);
  if (!options.silent) spawnLoot(mob, killer);
  if (!options.silent && mob.boss && mob.rarityIndex >= 6) distributeBossLoot(mob);
  if (activeSuper && activeSuper.id === mob.id) activeSuper = null;
  pushEvent('death', mob.x, mob.y, null, '', '#d8ffd0');
  if (mob.boss && mob.rarityIndex >= 6 && !options.silent) {
    announce(`The ${mob.rarity.name} ${mob.def.name} was defeated${killer ? ' by ' + killer.name : ''}!`, mob.rarity.color);
    if (killer) killer.bossKills++;
  }
  const def = mob.def;
  if (def.spawnOnDeath && def.spawnOnDeathCount) {
    for (let i = 0; i < def.spawnOnDeathCount; i++) {
      spawnMob(def.spawnOnDeath, mob.x + randomRange(-35, 35), mob.y + randomRange(-35, 35), Math.max(0, mob.rarityIndex - 1));
    }
  }
  if (def.splits) {
    const child = mob.defId === 'toxicSlime' ? 'slimeMedium' : mob.defId === 'slimeMedium' ? 'slimeMini' : null;
    if (child) {
      for (let i = 0; i < 2; i++) spawnMob(child, mob.x + randomRange(-28, 28), mob.y + randomRange(-28, 28), mob.rarityIndex);
    }
  }
  if (def.explodeOnDeath) {
    createEffect({
      type: 'poisonCloud', ownerType: 'mob', ownerId: mob.id, x: mob.x, y: mob.y,
      radius: 145, maxRadius: 145, life: 4.5, damage: Math.max(2, mob.damage * 0.45),
      interval: 0.6, color: '#9de36a'
    });
    pushEvent('explosion', mob.x, mob.y, null, 'SPORE BURST', '#a8cc58');
  }
}

function applyStatusToMob(mob, status, value, duration) {
  if (!mob) return;
  if (status === 'slow') { mob.slowUntil = Math.max(mob.slowUntil, worldTime + duration); mob.slowFactor = Math.min(mob.slowFactor, 1 - value); }
  else if (status === 'chill') { mob.chillUntil = Math.max(mob.chillUntil, worldTime + duration); }
  else if (status === 'burn') { mob.burnUntil = Math.max(mob.burnUntil, worldTime + duration); mob.burnDps = Math.max(mob.burnDps, value); }
  else if (status === 'poison') { mob.poisonUntil = Math.max(mob.poisonUntil, worldTime + duration); mob.poisonDps = Math.max(mob.poisonDps, value); }
  else if (status === 'shred') { mob.armorShredUntil = Math.max(mob.armorShredUntil, worldTime + duration); }
}

function updateMobStatuses(mob, dt) {
  if (mob.slowUntil < worldTime) mob.slowFactor = Math.min(1, mob.slowFactor + dt * 0.4);
  const statusTarget = mob.segments && mob.segments.length ? mob.segments[0] : mob;
  if (mob.burnUntil > worldTime) {
    statusTarget.hp -= mob.burnDps * dt;
    if (Math.random() < dt * 3) pushEvent('burn', mob.x, mob.y, mob.burnDps * dt, '', '#ff8a36');
    if (statusTarget.hp <= 0) {
      if (mob.segments) removeMobSegment(mob, 0, null); else killMob(mob, null);
      if (!mob.segments || !mob.segments.length) return false;
    } else if (mob.segments) refreshMobTotals(mob);
  }
  if (mob.poisonUntil > worldTime) {
    statusTarget.hp -= mob.poisonDps * dt;
    if (statusTarget.hp <= 0) {
      if (mob.segments) removeMobSegment(mob, 0, null); else killMob(mob, null);
      if (!mob.segments || !mob.segments.length) return false;
    } else if (mob.segments) refreshMobTotals(mob);
  } else {
    mob.poisonStacks = 0;
  }
  if (mob.def.stats.regen || mob.defId === 'starfishMob') {
    if (worldTime - mob.lastDamaged > 1.2) {
      const regenFactor = mob.regenReductionUntil > worldTime ? 0.5 : 1;
      statusTarget.hp = Math.min(statusTarget.maxHp, statusTarget.hp + (mob.regen || 0) * regenFactor * dt);
      if (mob.segments) refreshMobTotals(mob);
    }
  }
  if (mob.defId === 'clam') {
    if (mob.stateTimer <= 0) {
      mob.closed = !mob.closed;
      mob.stateTimer = mob.closed ? 2.2 : 3.2;
    }
  }
  if (mob.defId === 'pufferfish' && mob.expandedUntil > worldTime) {
    mob.radius = B.getMobStats(mob.defId, mob.rarityIndex).radius * 2.5;
  } else if (mob.defId === 'pufferfish') {
    mob.radius = B.getMobStats(mob.defId, mob.rarityIndex).radius;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Projectiles, area effects and summons
// ---------------------------------------------------------------------------

function createProjectile(options) {
  const projectile = {
    id: nextId('r'),
    ownerType: options.ownerType || 'mob',
    ownerId: options.ownerId || null,
    squadId: options.squadId || null,
    petalId: options.petalId || null,
    x: options.x,
    y: options.y,
    vx: options.vx,
    vy: options.vy,
    radius: options.radius || 6,
    damage: options.damage || 0,
    life: options.life || 1,
    maxLife: options.life || 1,
    color: options.color || '#ffffff',
    pierce: options.pierce || 0,
    hitIds: new Set(),
    homing: options.homing || false,
    boomerang: options.boomerang || false,
    originX: options.originX === undefined ? options.x : options.originX,
    originY: options.originY === undefined ? options.y : options.originY,
    explosionRadius: options.explosionRadius || 0,
    explosionDamage: options.explosionDamage || 0,
    chainCount: options.chainCount || 0,
    regenReduction: options.regenReduction || 0,
    burn: options.burn || 0,
    poison: options.poison || 0,
    type: options.type || 'generic',
    noWall: options.noWall || false,
    summonSource: options.summonSource || null
  };
  projectiles.set(projectile.id, projectile);
  return projectile;
}

function createEffect(options) {
  const effect = {
    id: nextId('e'),
    type: options.type,
    ownerType: options.ownerType || 'mob',
    ownerId: options.ownerId || null,
    squadId: options.squadId || null,
    x: options.x,
    y: options.y,
    radius: options.radius || 40,
    maxRadius: options.maxRadius || options.radius || 40,
    life: options.life || 2,
    maxLife: options.life || 2,
    damage: options.damage || 0,
    interval: options.interval || 0.5,
    nextTick: 0,
    color: options.color || '#ffffff',
    data: options.data || {},
    hitIds: new Set()
  };
  effects.set(effect.id, effect);
  return effect;
}

function createSummon(owner, kind, stats) {
  const summon = {
    id: nextId('u'),
    ownerId: owner.id,
    squadId: owner.squadId,
    kind,
    x: owner.x + randomRange(-35, 35),
    y: owner.y + randomRange(-35, 35),
    vx: 0, vy: 0,
    hp: stats.hp,
    maxHp: stats.hp,
    damage: stats.damage,
    radius: kind === 'tornado' ? 32 : kind === 'beetle' ? 14 : 9,
    speed: kind === 'tornado' ? 130 : kind === 'beetle' ? 185 : 215,
    angle: 0,
    attackTimer: 0,
    life: 90
  };
  summons.set(summon.id, summon);
  return summon;
}

function syncSummons(player) {
  const desired = { beetle: 0, ant: 0, tornado: 0 };
  for (const petal of player.active) {
    if (!petal || petal.hp <= 0) continue;
    const data = B.getPetalStats(petal.petalId, petal.rarityIndex);
    if (!data || !data.stats.summon) continue;
    desired[data.stats.summon] = (desired[data.stats.summon] || 0) + (data.stats.summonCount || 1);
    petal.summonStats = { hp: data.stats.summonHp || 40, damage: data.stats.summonDamage || 8 };
  }
  desired.ant = Math.min(3, desired.ant);
  const ownedByKind = { beetle: [], ant: [], tornado: [] };
  if (summons.size) {
    for (const summon of summons.values()) {
      if (summon.ownerId === player.id && ownedByKind[summon.kind]) ownedByKind[summon.kind].push(summon);
    }
  }
  for (const kind of Object.keys(desired)) {
    const owned = ownedByKind[kind] || [];
    if (owned.length > desired[kind]) {
      for (let i = 0; i < owned.length - desired[kind]; i++) summons.delete(owned[i].id);
    } else if (owned.length < desired[kind]) {
      let source = null;
      for (const petal of player.active) {
        if (!petal || petal.hp <= 0) continue;
        const data = B.getPetalStats(petal.petalId, petal.rarityIndex);
        if (data && data.stats.summon === kind) { source = data; break; }
      }
      if (source) {
        for (let i = owned.length; i < desired[kind]; i++) {
          createSummon(player, kind, { hp: source.stats.summonHp || 40, damage: source.stats.summonDamage || 8 });
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Player petal orbit and per-petal behaviour
// ---------------------------------------------------------------------------

function petalRadiusForMode(player) {
  if (player.defense) return B.PLAYER.DEFENSE_RADIUS;
  if (player.attack) return B.PLAYER.ATTACK_RADIUS;
  return B.PLAYER.ORBIT_RADIUS;
}

function updatePetalOrbit(player, dt) {
  if (!player.alive) { player.petalWorld = []; player.petalViews = []; return; }
  const orbitSpeed = B.PLAYER.ORBIT_SPEED * (player.mods.orbitSpeedMultiplier || 1) * (player.orbitDirection || 1);
  player.petalAngle += orbitSpeed * dt;
  const intact = [];
  for (let slot = 0; slot < player.active.length; slot++) {
    const petal = player.active[slot];
    if (!petal || petal.hp <= 0) continue;
    intact.push({ petal, slot });
  }
  const radius = petalRadiusForMode(player);
  const world = [];
  const count = Math.max(1, intact.length);
  for (let i = 0; i < intact.length; i++) {
    const item = intact[i];
    const data = B.getPetalStats(item.petal.petalId, item.petal.rarityIndex);
    if (!data) continue;
    let angle = player.petalAngle + (i / count) * Math.PI * 2;
    if (player.mods.counterRotate && i % 2 === 1) angle = -player.petalAngle + (i / count) * Math.PI * 2;
    let coralScale = 1;
    if (item.petal.petalId === 'coral') coralScale = 1 + (1 - player.hp / player.maxHp) * 0.5;
    const px = player.x + Math.cos(angle) * radius;
    const py = player.y + Math.sin(angle) * radius;
    // Petal attraction: each petal curves a little toward its nearest mob.
    // Deliberately subtle (capped pull, weaker in Defense) so hits connect
    // without petals leaving the ring. Lentils raise range, strength and cap.
    let ax = px;
    let ay = py;
    {
      const attraction = player.mods.attractionBonus || 0;
      const range = B.PLAYER.PETAL_ATTRACTION_RANGE + attraction * 150;
      const petalR = data.stats.radius * coralScale;
      let bestX = 0;
      let bestY = 0;
      let bestReach = 0;
      let bestD2 = Infinity;
      for (const entity of dynamicGrid.queryCircleRaw(px, py, range + 90)) {
        if (entity._netType !== 'mob' || entity.dead) continue;
        if (entity.segments && entity.segments.length) {
          for (const segment of entity.segments) {
            const d2 = dist2(px, py, segment.x, segment.y);
            if (d2 < bestD2) { bestD2 = d2; bestX = segment.x; bestY = segment.y; bestReach = entity.radius * 0.62; }
          }
        } else {
          const d2 = dist2(px, py, entity.x, entity.y);
          if (d2 < bestD2) { bestD2 = d2; bestX = entity.x; bestY = entity.y; bestReach = entity.radius; }
        }
      }
      if (bestD2 !== Infinity) {
        const dist = Math.sqrt(bestD2);
        const reach = petalR + bestReach;
        if (dist > 0.01 && dist < range + reach) {
          const gap = Math.max(0, dist - reach);
          const modeFactor = player.defense ? 0.3 : 1;
          const strength = (B.PLAYER.PETAL_ATTRACTION_STRENGTH + attraction * 0.34) * modeFactor;
          const maxPull = (B.PLAYER.PETAL_ATTRACTION_MAX_PULL + attraction * 48) * modeFactor;
          const pull = Math.min(gap * strength, maxPull);
          ax = px + ((bestX - px) / dist) * pull;
          ay = py + ((bestY - py) / dist) * pull;
        }
      }
    }
    const petals = [];
    const countGrains = data.stats.count || 1;
    for (let g = 0; g < countGrains; g++) {
      const ga = angle + (g / countGrains) * Math.PI * 2;
      petals.push({ x: ax + Math.cos(ga) * (countGrains > 1 ? 9 : 0), y: ay + Math.sin(ga) * (countGrains > 1 ? 9 : 0), grain: g });
    }
    const entry = {
      petal: item.petal,
      slot: item.slot,
      data,
      angle,
      x: ax,
      y: ay,
      radius: data.stats.radius * coralScale,
      coralScale,
      points: petals
    };
    world.push(entry);
  }
  player.petalWorld = world;
  player.petalViews = world.map(entry => ({
    uid: entry.petal.uid,
    petalId: entry.petal.petalId,
    rarity: entry.petal.rarityIndex,
    hp: Math.max(0, Math.round(entry.petal.hp * 10) / 10),
    maxHp: Math.round(entry.petal.maxHp * 10) / 10,
    x: Math.round(entry.x * 10) / 10,
    y: Math.round(entry.y * 10) / 10,
    angle: Math.round(entry.angle * 100) / 100,
    radius: Math.round(entry.radius * 10) / 10,
    grainCount: entry.data.stats.count || 1,
    coralScale: Math.round(entry.coralScale * 100) / 100
  }));
  for (let slot = 0; slot < player.active.length; slot++) {
    const petal = player.active[slot];
    if (!petal || petal.hp > 0) continue;
    const data = B.getPetalStats(petal.petalId, petal.rarityIndex);
    player.petalViews.push({
      uid: petal.uid,
      petalId: petal.petalId,
      rarity: petal.rarityIndex,
      hp: 0,
      maxHp: Math.round(petal.maxHp * 10) / 10,
      x: Math.round(player.x * 10) / 10,
      y: Math.round(player.y * 10) / 10,
      angle: 0,
      radius: Math.round(data.stats.radius * 10) / 10,
      grainCount: data.stats.count || 1,
      coralScale: 1,
      broken: true,
      reloadRemaining: Math.max(0, Math.round((petal.brokenUntil - worldTime) * 10) / 10)
    });
  }
}

function breakPetal(player, petal, data) {
  if (!petal || petal.hp > 0) return;
  petal.brokenUntil = worldTime + data.stats.reload;
  petal.hitCooldowns.clear();
  pushEvent('shatter', player.x, player.y, null, '', B.getRarity(petal.rarityIndex).color);
  if (petal.petalId === 'powder') {
    explodeArea(player, player.x, player.y, data.stats.explosionRadius || 90, data.stats.explosionDamage || 30, '#ff8a36');
  }
}

function damagePetal(player, petal, amount, attacker, data) {
  if (!petal || petal.hp <= 0 || amount <= 0) return;
  let final = amount;
  if (player.defense) final *= 0.55;
  if (petal.petalId === 'stinger') final = petal.hp;
  petal.hp -= final;
  if (petal.hp <= 0) {
    petal.hp = 0;
    breakPetal(player, petal, data || B.getPetalStats(petal.petalId, petal.rarityIndex));
  }
}

function explodeArea(player, x, y, radius, damage, color) {
  createEffect({
    type: 'explosion', ownerType: 'player', ownerId: player.id, squadId: player.squadId,
    x, y, radius, maxRadius: radius, life: 0.55, damage: 0, interval: 999, color: color || '#ff8a36',
    data: { visualOnly: true }
  });
  const candidates = dynamicGrid.queryCircle(x, y, radius + 60);
  for (const entity of candidates) {
    if (entity._netType !== 'mob' || entity.dead) continue;
    if (dist2(x, y, entity.x, entity.y) > (radius + entity.radius) ** 2) continue;
    damageMob(entity, damage, player, { hitX: entity.x, hitY: entity.y, trueDamage: true });
  }
  pushEvent('explosion', x, y, null, '', color || '#ff8a36');
}

function chainLightning(player, x, y, count, range, damage, falloff) {
  const hit = new Set();
  let currentX = x;
  let currentY = y;
  let currentDamage = damage;
  for (let i = 0; i < count; i++) {
    const candidates = dynamicGrid.queryCircle(currentX, currentY, range);
    let best = null;
    let bestD = Infinity;
    for (const entity of candidates) {
      if (entity._netType !== 'mob' || entity.dead || hit.has(entity.id)) continue;
      const d = dist2(currentX, currentY, entity.x, entity.y);
      if (d < bestD) { bestD = d; best = entity; }
    }
    if (!best) break;
    hit.add(best.id);
    damageMob(best, currentDamage, player, { hitX: best.x, hitY: best.y, trueDamage: true });
    pushEvent('chain', best.x, best.y, currentDamage, '', '#fff58a');
    currentX = best.x; currentY = best.y;
    currentDamage *= falloff;
  }
}

function applyPetalHitEffects(player, petal, data, mob, hitX, hitY) {
  const s = data.stats;
  switch (petal.petalId) {
    case 'pincer': applyStatusToMob(mob, 'slow', s.slow || 0.3, s.slowDuration || 2); break;
    case 'fang': healPlayer(player, (s.damage || 0) * (s.lifesteal || 0.15), 'fang'); break;
    case 'lightning': chainLightning(player, hitX, hitY, s.chainCount || 4, s.chainRange || 150, (s.damage || 8) * 0.7, s.chainFalloff || 0.72); break;
    case 'iris': {
      mob.poisonStacks = Math.min(s.poisonStacks || 3, (mob.poisonStacks || 0) + 1);
      applyStatusToMob(mob, 'poison', (s.poison || 4) * Math.max(1, mob.poisonStacks), s.poisonDuration || 3);
      break;
    }
    case 'bur': applyStatusToMob(mob, 'shred', s.armorShred || 0.3, s.shredDuration || 4); break;
    case 'frost': applyStatusToMob(mob, 'chill', s.chill || 0.35, s.chillDuration || 3); break;
    case 'ember': {
      applyStatusToMob(mob, 'burn', s.burn || 4, s.burnDuration || 3);
      for (const nearby of dynamicGrid.queryCircle(hitX, hitY, s.burnSpread || 110)) {
        if (nearby._netType === 'mob' && nearby !== mob && !nearby.dead) {
          applyStatusToMob(nearby, 'burn', (s.burn || 4) * 0.55, (s.burnDuration || 3) * 0.7);
        }
      }
      break;
    }
    case 'jelly': {
      createEffect({
        type: 'shockwave', ownerType: 'player', ownerId: player.id, squadId: player.squadId,
        x: hitX, y: hitY, radius: 8, maxRadius: s.shockRadius || 80, life: 0.45,
        damage: s.damage || 6, interval: 0.15, color: '#e49cf5', data: { knockback: s.shockKnockback || 40 }
      });
      break;
    }
    case 'void': {
      createEffect({
        type: 'gravityWell', ownerType: 'player', ownerId: player.id, squadId: player.squadId,
        x: hitX, y: hitY, radius: s.gravityRadius || 100, maxRadius: s.gravityRadius || 100,
        life: s.gravityDuration || 1.6, interval: 0.1, color: '#c76dff',
        data: { force: s.gravityForce || 260 }
      });
      break;
    }
    default: break;
  }
  // Generic status / chain / shockwave behaviour driven purely by petal stats,
  // which is how all 200 expansion petals obtain distinct combat effects.
  if (petal.petalId !== 'iris' && s.poison) applyStatusToMob(mob, 'poison', s.poison, s.poisonDuration || 3);
  if (petal.petalId !== 'frost' && s.chill) applyStatusToMob(mob, 'chill', s.chill, s.chillDuration || 3);
  if (petal.petalId !== 'ember' && s.burn) applyStatusToMob(mob, 'burn', s.burn, s.burnDuration || 3);
  if (s.slow && petal.petalId !== 'pincer') applyStatusToMob(mob, 'slow', s.slow, s.slowDuration || 2);
  if (s.armorShred && petal.petalId !== 'bur') applyStatusToMob(mob, 'shred', s.armorShred, s.shredDuration || 4);
  if (s.lifesteal && petal.petalId !== 'fang') healPlayer(player, (s.damage || 0) * s.lifesteal, 'generic');
  if (s.chainCount && petal.petalId !== 'lightning') chainLightning(player, hitX, hitY, s.chainCount, s.chainRange || 150, (s.damage || 8) * 0.7, s.chainFalloff || 0.72);
  if (s.gravityForce && petal.petalId !== 'void') {
    createEffect({
      type: 'gravityWell', ownerType: 'player', ownerId: player.id, squadId: player.squadId,
      x: hitX, y: hitY, radius: s.gravityRadius || 100, maxRadius: s.gravityRadius || 100,
      life: s.gravityDuration || 1.6, interval: 0.1, color: '#c76dff', data: { force: s.gravityForce }
    });
  }
  if (s.shockRadius && petal.petalId !== 'jelly') {
    createEffect({
      type: 'shockwave', ownerType: 'player', ownerId: player.id, squadId: player.squadId,
      x: hitX, y: hitY, radius: 8, maxRadius: s.shockRadius, life: 0.45,
      damage: s.damage || 6, interval: 0.15, color: '#e49cf5', data: { knockback: s.shockKnockback || 40 }
    });
  }
}

function firePetalAbility(player, petal, data) {
  const s = data.stats;
  const aim = player.aimAngle || player.angle;
  const target = nearestMobTo(player.x, player.y, 520);
  const targetAngle = target ? Math.atan2(target.y - player.y, target.x - player.x) : aim;
  const originalRanged = ['pea', 'pollen', 'dandelion', 'missile', 'web', 'wing', 'laser'];
  if (!originalRanged.includes(petal.petalId)) {
    if (s.trapRadius) {
      createEffect({
        type: 'webTrap', ownerType: 'player', ownerId: player.id, squadId: player.squadId,
        x: player.x + Math.cos(targetAngle) * 90, y: player.y + Math.sin(targetAngle) * 90,
        radius: s.trapRadius, maxRadius: s.trapRadius, life: s.trapLife || 6,
        interval: 0.25, damage: 0, color: '#e9eef0', data: { slow: s.trapSlow || 0.62 }
      });
      return true;
    }
    if (s.cloudRadius) {
      const behindAngle = Math.hypot(player.vx, player.vy) > 10 ? Math.atan2(player.vy, player.vx) : aim + Math.PI;
      createEffect({
        type: 'pollenCloud', ownerType: 'player', ownerId: player.id, squadId: player.squadId,
        x: player.x - Math.cos(behindAngle) * 34, y: player.y - Math.sin(behindAngle) * 34,
        radius: s.cloudRadius, maxRadius: s.cloudRadius, life: s.cloudLife || 4,
        interval: s.cloudInterval || 0.3, damage: s.damage, color: '#f6df69'
      });
      return true;
    }
    if (s.projectileSpeed) {
      const count = s.projectileCount || 1;
      for (let i = 0; i < count; i++) {
        const spread = count > 1 ? (i - (count - 1) / 2) * 0.24 : 0;
        const angle = targetAngle + spread;
        createProjectile({
          ownerType: 'player', ownerId: player.id, squadId: player.squadId, petalId: petal.petalId,
          x: player.x, y: player.y,
          vx: Math.cos(angle) * s.projectileSpeed, vy: Math.sin(angle) * s.projectileSpeed,
          radius: (data.stats.radius || 12) * 0.62, damage: s.damage,
          life: s.projectileLife || 1.2, color: '#ffe65d',
          pierce: s.pierce || 0, explosionRadius: s.explosionRadius || 0,
          explosionDamage: s.explosionDamage || 0, poison: s.poison || 0, burn: s.burn || 0
        });
      }
      return true;
    }
    return false;
  }
  switch (petal.petalId) {
    case 'pea': {
      const count = s.projectileCount || 4;
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * Math.PI * 2 + player.petalAngle;
        createProjectile({
          ownerType: 'player', ownerId: player.id, squadId: player.squadId, petalId: petal.petalId,
          x: player.x, y: player.y, vx: Math.cos(angle) * (s.projectileSpeed || 500), vy: Math.sin(angle) * (s.projectileSpeed || 500),
          radius: 7, damage: s.damage, life: s.projectileLife || 0.75, color: '#76d65b'
        });
      }
      return true;
    }
    case 'pollen': {
      const behindAngle = Math.hypot(player.vx, player.vy) > 10 ? Math.atan2(player.vy, player.vx) : aim + Math.PI;
      createEffect({
        type: 'pollenCloud', ownerType: 'player', ownerId: player.id, squadId: player.squadId,
        x: player.x - Math.cos(behindAngle) * 34, y: player.y - Math.sin(behindAngle) * 34,
        radius: s.cloudRadius || 42, maxRadius: s.cloudRadius || 42,
        life: s.cloudLife || 4, interval: s.cloudInterval || 0.3, damage: s.damage, color: '#f6df69'
      });
      return true;
    }
    case 'dandelion': {
      createProjectile({
        ownerType: 'player', ownerId: player.id, squadId: player.squadId, petalId: petal.petalId,
        x: player.x, y: player.y, vx: Math.cos(targetAngle) * (s.projectileSpeed || 380), vy: Math.sin(targetAngle) * (s.projectileSpeed || 380),
        radius: 8, damage: s.damage, life: s.projectileLife || 1.6, color: '#f5f0d2', pierce: s.pierce || 2, regenReduction: s.regenReduction || 0.5
      });
      return true;
    }
    case 'missile': {
      createProjectile({
        ownerType: 'player', ownerId: player.id, squadId: player.squadId, petalId: petal.petalId,
        x: player.x, y: player.y, vx: Math.cos(targetAngle) * (s.projectileSpeed || 440), vy: Math.sin(targetAngle) * (s.projectileSpeed || 440),
        radius: 9, damage: s.damage, life: s.projectileLife || 1.4, color: '#ef6a4d',
        explosionRadius: s.explosionRadius || 60, explosionDamage: s.explosionDamage || 15
      });
      return true;
    }
    case 'web': {
      createEffect({
        type: 'webTrap', ownerType: 'player', ownerId: player.id, squadId: player.squadId,
        x: player.x + Math.cos(targetAngle) * 90, y: player.y + Math.sin(targetAngle) * 90,
        radius: s.trapRadius || 55, maxRadius: s.trapRadius || 55, life: s.trapLife || 6,
        interval: 0.25, damage: 0, color: '#e9eef0', data: { slow: s.trapSlow || 0.62 }
      });
      return true;
    }
    case 'wing': {
      createProjectile({
        ownerType: 'player', ownerId: player.id, squadId: player.squadId, petalId: petal.petalId,
        x: player.x, y: player.y, vx: Math.cos(targetAngle) * (s.projectileSpeed || 360), vy: Math.sin(targetAngle) * (s.projectileSpeed || 360),
        radius: 12, damage: s.damage, life: s.projectileLife || 1.35, color: '#f2f5ff', boomerang: true
      });
      return true;
    }
    case 'laser': {
      const target = nearestMobTo(player.x, player.y, s.beamRange || 280);
      if (target) {
        createEffect({
          type: 'beam', ownerType: 'player', ownerId: player.id, squadId: player.squadId,
          x: player.x, y: player.y, radius: s.beamRange || 280, maxRadius: s.beamRange || 280,
          life: 0.13, interval: 999, damage: 0, color: '#ff5d8f',
          data: { targetX: target.x, targetY: target.y }
        });
        damageMob(target, s.damage, player, { hitX: target.x, hitY: target.y, trueDamage: true });
      }
      return true;
    }
    default: return false;
  }
}

function nearestMobTo(x, y, range) {
  let best = null;
  let bestD = range * range;
  for (const entity of dynamicGrid.queryCircleRaw(x, y, range)) {
    if (entity._netType !== 'mob' || entity.dead) continue;
    const d = dist2(x, y, entity.x, entity.y);
    if (d < bestD) { bestD = d; best = entity; }
  }
  return best;
}

function updatePlayerPetals(player, dt) {
  for (const petal of player.active) {
    if (!petal) continue;
    const data = B.getPetalStats(petal.petalId, petal.rarityIndex);
    if (!data) continue;
    if (petal.hp <= 0) {
      if (worldTime >= petal.brokenUntil) {
        petal.hp = petal.maxHp;
        petal.abilityTimer = 0;
        petal.hitCooldowns.clear();
        pushEvent('pop', player.x, player.y, null, '', B.getRarity(petal.rarityIndex).color);
      }
      continue;
    }
    const s = data.stats;
    petal.abilityTimer -= dt;
    petal.tickTimer -= dt;
    switch (petal.petalId) {
      case 'leaf':
        if (petal.tickTimer <= 0) { healPlayer(player, s.regen || 1, 'leaf'); petal.tickTimer = 1; }
        break;
      case 'starfish':
        if (player.hp / player.maxHp < (s.regenThreshold || 0.75)) healPlayer(player, (s.regen || 3) * dt, 'starfish');
        break;
      case 'yucca':
        if (player.defense) healPlayer(player, (s.regen || 3) * dt, 'yucca');
        break;
      case 'rose':
        if (petal.absorbTimer <= 0) petal.absorbTimer = s.absorbDelay || 1;
        petal.absorbTimer -= dt;
        if (petal.absorbTimer <= 0) {
          healPlayer(player, s.heal || 20, 'rose');
          petal.hp = 0;
          breakPetal(player, petal, data);
        }
        break;
      case 'dahlia':
        if (petal.abilityTimer <= 0) {
          petal.abilityTimer = s.pulseInterval || 4;
          healPlayer(player, s.heal || 8, 'dahlia');
          if (player.squadId) {
            const squad = squads.get(player.squadId);
            if (squad) for (const id of squad.members) {
              const mate = players.get(id);
              if (mate && mate !== player && mate.alive && B.distanceSq(mate.x, mate.y, player.x, player.y) < (s.pulseRadius || 240) ** 2) healPlayer(mate, s.heal || 8, 'dahlia');
            }
          }
        }
        break;
      case 'shell':
        if (player.shield < player.mods.shieldMax) player.shield = Math.min(player.mods.shieldMax, player.shield + (s.shieldRecharge || 2) * dt);
        break;
      case 'honey':
        for (const entity of dynamicGrid.queryCircleRaw(player.x, player.y, s.auraRadius || 180)) {
          if (entity._netType === 'mob' && !entity.dead) applyStatusToMob(entity, 'slow', s.mobSlow || 0.2, 0.2);
        }
        break;
      case 'uranium':
        if (petal.tickTimer <= 0) {
          petal.tickTimer = 0.5;
          for (const entity of dynamicGrid.queryCircle(player.x, player.y, s.auraRadius || 120)) {
            if (entity._netType === 'mob') damageMob(entity, (s.radiation || 5) * 0.5, player, { hitX: entity.x, hitY: entity.y, trueDamage: true });
            else if (entity._netType === 'player' && entity.id !== player.id && entity.alive) {
              const victim = players.get(entity.id);
              if (victim && B.BIOMES[B.getBiomeAt(victim.x, victim.y)].pvp) damagePlayer(victim, (s.radiation || 5) * 0.5, { type: 'player', entity: player, name: player.name }, { dot: true, type: 'radiation' });
            }
          }
        }
        break;
      case 'lotus':
        if (petal.tickTimer <= 0) {
          petal.tickTimer = s.cleanseInterval || 1.2;
          player.burnUntil = 0;
          player.poisonUntil = 0;
        }
        break;
      case 'bubble':
        if (player.defense && !player.wasDefense && petal.abilityTimer <= 0) {
          petal.abilityTimer = s.reload || 3;
          const dir = Math.hypot(player.vx, player.vy) > 8 ? Math.atan2(player.vy, player.vx) : player.aimAngle;
          player.vx += Math.cos(dir) * (s.dashSpeed || 600);
          player.vy += Math.sin(dir) * (s.dashSpeed || 600);
          pushEvent('dash', player.x, player.y, null, '', '#b8f4ff');
        }
        break;
      case 'pea': case 'dandelion': case 'missile': case 'web': case 'wing': case 'laser': case 'pollen':
        if (player.attack && petal.abilityTimer <= 0) {
          if (firePetalAbility(player, petal, data)) petal.abilityTimer = Math.max(0.35, (s.reload || 1) * 0.55);
        }
        break;
      default: {
        if (s.regen && petal.tickTimer <= 0) { healPlayer(player, s.regen, 'generic-regen'); petal.tickTimer = 1; }
        if (s.shield && player.shield < (player.mods.shieldMax || 0)) player.shield = Math.min(player.mods.shieldMax, player.shield + (s.shieldRecharge || 3) * dt);
        if (s.heal) {
          if (petal.absorbTimer <= 0) petal.absorbTimer = s.absorbDelay || 1.1;
          petal.absorbTimer -= dt;
          if (petal.absorbTimer <= 0) {
            healPlayer(player, s.heal, 'generic-heal');
            petal.hp = 0;
            breakPetal(player, petal, data);
          }
        }
        if (s.dashSpeed && player.defense && !player.wasDefense && petal.abilityTimer <= 0) {
          petal.abilityTimer = s.reload || 3;
          const dir = Math.hypot(player.vx, player.vy) > 8 ? Math.atan2(player.vy, player.vx) : player.aimAngle;
          player.vx += Math.cos(dir) * s.dashSpeed;
          player.vy += Math.sin(dir) * s.dashSpeed;
          pushEvent('dash', player.x, player.y, null, '', '#b8f4ff');
        }
        if (s.radiation && petal.tickTimer <= 0) {
          petal.tickTimer = 0.5;
          for (const entity of dynamicGrid.queryCircle(player.x, player.y, s.auraRadius || 120)) {
            if (entity._netType === 'mob') damageMob(entity, (s.radiation || 5) * 0.5, player, { hitX: entity.x, hitY: entity.y, trueDamage: true });
          }
        }
        if (s.mobSlow && petal.tickTimer <= 0) {
          petal.tickTimer = 0.35;
          for (const entity of dynamicGrid.queryCircleRaw(player.x, player.y, s.auraRadius || 180)) {
            if (entity._netType === 'mob' && !entity.dead) applyStatusToMob(entity, 'slow', s.mobSlow, 0.4);
          }
        }
        if (player.attack && petal.abilityTimer <= 0 && (s.projectileSpeed || s.trapRadius || s.cloudRadius)) {
          if (firePetalAbility(player, petal, data)) petal.abilityTimer = Math.max(0.35, (s.reload || 1) * 0.55);
        }
        break;
      }
    }
  }
  if (player.mods.honeyAura) {
    const honey = player.active.find(p => {
      if (!p || p.hp <= 0) return false;
      const d = B.getPetalStats(p.petalId, p.rarityIndex);
      return d && d.stats.xpPull;
    });
    if (honey) {
      const stats = B.getPetalStats(honey.petalId, honey.rarityIndex).stats;
      for (const pickup of pickups.values()) {
        if (pickup.type === 'xp' && canSeePickup(player, pickup) && dist2(pickup.x, pickup.y, player.x, player.y) < 260 * 260) {
          const d = Math.max(1, B.distance(pickup.x, pickup.y, player.x, player.y));
          pickup.x += ((player.x - pickup.x) / d) * (stats.xpPull || 180) * dt;
          pickup.y += ((player.y - pickup.y) / d) * (stats.xpPull || 180) * dt;
        }
      }
    }
  }
  if (player.spongeStored > 0) {
    const release = Math.min(player.spongeStored, (player.spongeStored / 5) * dt + 0.005);
    player.spongeStored -= release;
    damagePlayer(player, release, { type: 'environment' }, { ignoreInvulnerability: true, dot: true, type: 'dot' });
  }
  player.wasDefense = player.defense;
  player.wasAttack = player.attack;
  syncSummons(player);
}

// ---------------------------------------------------------------------------
// Player movement and status
// ---------------------------------------------------------------------------

function updatePlayer(player, dt) {
  if (!player.alive) {
    if (worldTime >= player.respawnAt) respawnPlayer(player);
    return;
  }
  const input = player.input;
  const magic = Math.hypot(input.moveX, input.moveY);
  player.lastMoveMagnitude = magic;
  const terrain = terrainAt(player.x, player.y);
  const speed = B.PLAYER.BASE_SPEED * terrain.speedFactor * (1 - (player.mods.moveSpeedPenalty || 0)) * (player.stunUntil > worldTime ? 0.45 : 1);
  const targetX = magic > 0.01 ? (input.moveX / Math.max(1, magic)) * speed : 0;
  const targetY = magic > 0.01 ? (input.moveY / Math.max(1, magic)) * speed : 0;
  const accel = B.PLAYER.ACCELERATION;
  player.vx += (targetX - player.vx) * Math.min(1, accel * dt);
  player.vy += (targetY - player.vy) * Math.min(1, accel * dt);
  if (magic < 0.01) {
    const friction = Math.max(0, 1 - B.PLAYER.FRICTION * dt);
    player.vx *= friction;
    player.vy *= friction;
  }
  player.x += (player.vx + terrain.pushX) * dt;
  player.y += (player.vy + terrain.pushY) * dt;
  resolveStaticCollisions(player, B.PLAYER.RADIUS);
  checkPortals(player);
  player.attack = !!input.attack;
  player.defense = !!input.defense;
  player.orbitDirection = player.mods.reverseOrbit ? -1 : 1;
  if (magic > 0.15) player.angle = Math.atan2(input.moveY, input.moveX);
  player.aimAngle = Number.isFinite(input.aimAngle) ? input.aimAngle : player.angle;

  if (terrain.acidDps > 0) {
    player.acidAccumulator += terrain.acidDps * dt;
    if (player.acidAccumulator >= 0.6) {
      const acid = player.acidAccumulator;
      player.acidAccumulator = 0;
      damagePlayer(player, acid, { type: 'environment' }, { dot: true, ignoreInvulnerability: true, type: 'acid' });
      for (const petal of player.active) {
        if (!petal || petal.hp <= 0) continue;
        const data = B.getPetalStats(petal.petalId, petal.rarityIndex);
        damagePetal(player, petal, acid * 0.7, { type: 'hazard' }, data);
      }
    }
  } else player.acidAccumulator = Math.max(0, player.acidAccumulator - dt);
  if (player.burnUntil > worldTime) damagePlayer(player, player.burnDps * dt, { type: 'environment' }, { dot: true, ignoreInvulnerability: true, type: 'dot' });
  if (player.poisonUntil > worldTime) damagePlayer(player, player.poisonDps * dt, { type: 'environment' }, { dot: true, ignoreInvulnerability: true, type: 'poison' });
  if (player.leechUntil > worldTime) damagePlayer(player, player.leechDps * dt, { type: 'environment' }, { dot: true, ignoreInvulnerability: true, type: 'dot' });

  recalcPlayer(player);
  updatePlayerPetals(player, dt);
  updatePetalOrbit(player, dt);

  for (const petal of player.active) {
    if (!petal) continue;
    if (petal.hitCooldowns.size > 80) {
      for (const [key, time] of petal.hitCooldowns) if (worldTime - time > 8) petal.hitCooldowns.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// Mob AI
// ---------------------------------------------------------------------------

function moveMob(mob, tx, ty, speed, dt, stopDistance = 0) {
  const dx = tx - mob.x;
  const dy = ty - mob.y;
  const d = Math.hypot(dx, dy);
  if (d <= stopDistance || d < 0.1) {
    mob.vx *= Math.max(0, 1 - dt * 5);
    mob.vy *= Math.max(0, 1 - dt * 5);
  } else {
    mob.facing = Math.atan2(dy, dx);
    mob.angle = mob.facing;
    mob.vx = (dx / d) * speed;
    mob.vy = (dy / d) * speed;
  }
  let factor = 1;
  if (mob.slowUntil > worldTime) factor *= mob.slowFactor;
  if (mob.chillUntil > worldTime) factor *= 0.65;
  mob.x += mob.vx * factor * dt;
  mob.y += mob.vy * factor * dt;
  resolveStaticCollisions(mob, mob.radius * (mob.segments ? 0.55 : 0.8));
}

function wanderMob(mob, speed, dt) {
  mob.stateTimer -= dt;
  if (mob.stateTimer <= 0) {
    mob.stateTimer = randomRange(1.5, 4);
    mob.wanderAngle = Math.random() * Math.PI * 2;
  }
  const x = mob.x + Math.cos(mob.wanderAngle || 0) * 120;
  const y = mob.y + Math.sin(mob.wanderAngle || 0) * 120;
  moveMob(mob, x, y, speed * 0.45, dt);
}

function fireMobProjectile(mob, target, options = {}) {
  if (!target) return;
  const angle = Math.atan2(target.y - mob.y, target.x - mob.x);
  const speed = options.speed || 280;
  createProjectile({
    ownerType: 'mob', ownerId: mob.id, x: mob.x, y: mob.y,
    vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
    radius: options.radius || 7, damage: mob.damage * (options.damageFactor || 0.8),
    life: options.life || 2.4, color: options.color || mob.def.visual.accent,
    type: options.type || 'mobShot', poison: options.poison || 0, burn: options.burn || 0,
    homing: options.homing || false
  });
}

function updateCentipede(mob, dt, mode) {
  const target = nearestPlayer(mob.x, mob.y, mob.boss ? 1800 : 900);
  if (target) mob.targetId = target.id;
  const targetEntity = target || null;
  mob.stateTimer += dt;
  const baseSpeed = mob.speed * (mode === 'fast' ? 1.25 : 1);
  let goalX;
  let goalY;
  if (targetEntity) {
    goalX = targetEntity.x;
    goalY = targetEntity.y;
  } else {
    mob.wanderAngle = mob.wanderAngle || Math.random() * Math.PI * 2;
    goalX = mob.x + Math.cos(mob.wanderAngle) * 300;
    goalY = mob.y + Math.sin(mob.wanderAngle) * 300;
  }
  const angleToGoal = Math.atan2(goalY - mob.y, goalX - mob.x);
  const weave = Math.sin(mob.stateTimer * (mode === 'fast' ? 5 : 3.2)) * (mode === 'fast' ? 0.9 : 0.55);
  const moveAngle = angleToGoal + weave;
  moveMob(mob, mob.x + Math.cos(moveAngle) * 150, mob.y + Math.sin(moveAngle) * 150, baseSpeed, dt);
  mob.angle = Math.atan2(mob.vy, mob.vx);
  if (!mob.segments) return;
  const spacing = mob.def.segmentSpacing || 23;
  for (let i = 0; i < mob.segments.length; i++) {
    const segment = mob.segments[i];
    if (i === 0) {
      segment.x = mob.x;
      segment.y = mob.y;
      segment.angle = mob.angle;
    } else {
      const prev = mob.segments[i - 1];
      const dx = prev.x - segment.x;
      const dy = prev.y - segment.y;
      const d = Math.hypot(dx, dy) || 1;
      segment.x = prev.x - (dx / d) * spacing;
      segment.y = prev.y - (dy / d) * spacing;
      segment.angle = Math.atan2(dy, dx);
    }
  }
}

function updateMobAI(mob, dt) {
  if (!updateMobStatuses(mob, dt)) return;
  mob.stateTimer -= dt;
  mob.abilityTimer -= dt * (mob.chillUntil > worldTime ? 0.65 : 1);
  mob.attackCooldown -= dt;
  mob.summonTimer -= dt;
  mob.contactTimer -= dt;
  const target = nearestPlayer(mob.x, mob.y, mob.boss ? 2200 : mob.provoked ? 900 : 700);
  if (target) mob.targetId = target.id;
  const targetEntity = target ? players.get(mob.targetId) : null;
  const validTarget = targetEntity && targetEntity.alive ? targetEntity : null;
  const behavior = mob.def.behavior;

  switch (behavior) {
    case 'wander':
      wanderMob(mob, mob.speed, dt);
      if (validTarget && B.distance(mob.x, mob.y, validTarget.x, validTarget.y) < 180 && mob.provoked) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 25);
      break;
    case 'neutralFlyer':
      if (mob.provoked && validTarget) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 20);
      else wanderMob(mob, mob.speed, dt);
      break;
    case 'antSwarm': case 'soldierAnt': case 'fireAnt': {
      if (validTarget) moveMob(mob, validTarget.x, validTarget.y, mob.speed * (behavior === 'fireAnt' ? 1.2 : 1), dt, 18);
      else wanderMob(mob, mob.speed, dt);
      break;
    }
    case 'queenAnt':
      if (validTarget) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 80);
      else wanderMob(mob, mob.speed * 0.5, dt);
      if (mob.summonTimer <= 0 && validTarget) {
        mob.summonTimer = randomRange(4.5, 7);
        const adds = mob.def.spawnAdds || [];
        for (let i = 0; i < 2; i++) {
          const id = adds[i % adds.length];
          if (id) spawnMob(id, mob.x + randomRange(-60, 60), mob.y + randomRange(-60, 60), Math.max(0, mob.rarityIndex - 1));
        }
        pushEvent('summon', mob.x, mob.y, null, 'BROOD', '#f1cc68');
      }
      break;
    case 'bumblebee':
      if (validTarget) {
        const d = B.distance(mob.x, mob.y, validTarget.x, validTarget.y);
        if (d > 220) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 120);
        else if (d < 130) moveMob(mob, mob.x - (validTarget.x - mob.x), mob.y - (validTarget.y - mob.y), mob.speed * 0.4, dt, 0);
        if (mob.abilityTimer <= 0) {
          mob.abilityTimer = 2.4;
          fireMobProjectile(mob, validTarget, { speed: 160, radius: 12, damageFactor: 0.65, life: 3, color: '#f4d35e', type: 'pollen' });
        }
      } else wanderMob(mob, mob.speed * 0.8, dt);
      break;
    case 'hornet':
      if (validTarget) {
        moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 140);
        if (mob.abilityTimer <= 0) {
          mob.abilityTimer = 1.2;
          fireMobProjectile(mob, validTarget, { speed: 430, radius: 5, damageFactor: 1, life: 1.3, color: '#f2c94c', type: 'stinger' });
        }
      } else wanderMob(mob, mob.speed, dt);
      break;
    case 'centipede': updateCentipede(mob, dt, 'normal'); break;
    case 'centipedeFast': updateCentipede(mob, dt, 'fast'); break;
    case 'centipedeArmored': updateCentipede(mob, dt, 'armored'); break;
    case 'boulder': case 'cactusMob': case 'sporeBarrel':
      mob.vx = 0; mob.vy = 0;
      break;
    case 'plantShooter':
      if (validTarget && B.distance(mob.x, mob.y, validTarget.x, validTarget.y) < 480 && mob.abilityTimer <= 0) {
        mob.abilityTimer = 2.1;
        fireMobProjectile(mob, validTarget, { speed: 135, radius: 9, damageFactor: 0.7, life: 3.2, color: '#f0e39a', type: 'seed' });
      }
      break;
    case 'charger':
      if (validTarget) {
        if (mob.state === 'wander' && B.distance(mob.x, mob.y, validTarget.x, validTarget.y) < 430) { mob.state = 'telegraph'; mob.stateTimer = 0.55; }
        if (mob.state === 'telegraph') {
          if (mob.stateTimer <= 0) { mob.state = 'charge'; mob.stateTimer = 0.55; mob.chargeAngle = Math.atan2(validTarget.y - mob.y, validTarget.x - mob.x); }
        } else if (mob.state === 'charge') {
          moveMob(mob, mob.x + Math.cos(mob.chargeAngle) * 180, mob.y + Math.sin(mob.chargeAngle) * 180, mob.speed * 3.3, dt, 0);
          if (mob.stateTimer <= 0) { mob.state = 'wander'; mob.stateTimer = 1.1; }
        } else moveMob(mob, validTarget.x, validTarget.y, mob.speed * 0.55, dt, 25);
      } else wanderMob(mob, mob.speed, dt);
      break;
    case 'scorpion':
      if (validTarget) {
        const d = B.distance(mob.x, mob.y, validTarget.x, validTarget.y);
        if (d > 260) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 200);
        else if (d < 150) moveMob(mob, mob.x - (validTarget.x - mob.x), mob.y - (validTarget.y - mob.y), mob.speed * 0.7, dt, 0);
        if (mob.abilityTimer <= 0) {
          mob.abilityTimer = 2.2;
          fireMobProjectile(mob, validTarget, { speed: 330, radius: 6, damageFactor: 0.8, poison: mob.damage * 0.35, color: '#8fdf68', type: 'poisonSting' });
        }
      } else wanderMob(mob, mob.speed, dt);
      break;
    case 'sandstorm':
      mob.wanderAngle = (mob.wanderAngle || 0) + Math.sin(worldTime * 2 + mob.spawnX) * dt * 3;
      moveMob(mob, mob.x + Math.cos(mob.wanderAngle) * 150, mob.y + Math.sin(mob.wanderAngle) * 150, mob.speed, dt);
      if (validTarget) {
        const dx = mob.x - validTarget.x;
        const dy = mob.y - validTarget.y;
        const d = Math.hypot(dx, dy) || 1;
        if (d < 180) { validTarget.x -= (dx / d) * 55 * dt; validTarget.y -= (dy / d) * 55 * dt; }
      }
      break;
    case 'shinyLadybug':
      if (validTarget && mob.provoked) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 30);
      else wanderMob(mob, mob.speed, dt);
      break;
    case 'tumbleweed':
      mob.wanderAngle = (mob.wanderAngle || 0) + dt * 1.7;
      moveMob(mob, mob.x + Math.cos(mob.wanderAngle) * 100, mob.y + Math.sin(mob.wanderAngle) * 100, mob.speed, dt);
      mob.angle += dt * 9;
      break;
    case 'locust':
      if (validTarget) {
        if (mob.state === 'wander') { mob.state = 'pause'; mob.stateTimer = 0.65; }
        if (mob.state === 'pause' && mob.stateTimer <= 0) { mob.state = 'lunge'; mob.stateTimer = 0.35; mob.chargeAngle = Math.atan2(validTarget.y - mob.y, validTarget.x - mob.x); }
        if (mob.state === 'lunge') {
          moveMob(mob, mob.x + Math.cos(mob.chargeAngle) * 180, mob.y + Math.sin(mob.chargeAngle) * 180, mob.speed * 3, dt);
          if (mob.stateTimer <= 0) { mob.state = 'wander'; mob.stateTimer = 1.4; }
        } else if (mob.state === 'wander') moveMob(mob, validTarget.x, validTarget.y, mob.speed * 0.5, dt, 60);
      } else wanderMob(mob, mob.speed, dt);
      break;
    case 'scarab':
      if (validTarget) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 24);
      else wanderMob(mob, mob.speed * 0.6, dt);
      mob.facing = Math.atan2(mob.vy, mob.vx);
      break;
    case 'wasp':
      if (validTarget) {
        moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 190);
        if (mob.abilityTimer <= 0) {
          mob.abilityTimer = 2.3;
          const base = Math.atan2(validTarget.y - mob.y, validTarget.x - mob.x);
          for (let i = -1; i <= 1; i++) {
            createProjectile({
              ownerType: 'mob', ownerId: mob.id, x: mob.x, y: mob.y,
              vx: Math.cos(base + i * 0.12) * 360, vy: Math.sin(base + i * 0.12) * 360,
              radius: 5, damage: mob.damage * 0.65, life: 1.4, color: '#d7a62e', type: 'needle'
            });
          }
        }
      } else wanderMob(mob, mob.speed, dt);
      break;
    case 'mantis':
      if (validTarget && B.distance(mob.x, mob.y, validTarget.x, validTarget.y) < 260) {
        mob.provoked = true;
        moveMob(mob, validTarget.x, validTarget.y, mob.speed * 1.6, dt, 35);
        mob.attackCooldown = Math.max(mob.attackCooldown, 0);
      } else if (!mob.provoked) {
        mob.vx = 0; mob.vy = 0;
      } else wanderMob(mob, mob.speed * 0.5, dt);
      break;
    case 'leafbug':
      if (validTarget) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 20);
      else wanderMob(mob, mob.speed * 0.5, dt);
      break;
    case 'bush':
      mob.vx = 0; mob.vy = 0;
      if (!mob.hiddenTriggered && validTarget && B.distance(mob.x, mob.y, validTarget.x, validTarget.y) < 170) {
        mob.hiddenTriggered = true;
        for (const id of mob.def.conceals || []) spawnMob(id, mob.x + randomRange(-30, 30), mob.y + randomRange(-30, 30), mob.rarityIndex);
        pushEvent('ambush', mob.x, mob.y, null, 'AMBUSH!', '#8fd477');
      }
      break;
    case 'firefly':
      if (validTarget && mob.provoked) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 120);
      else wanderMob(mob, mob.speed, dt);
      break;
    case 'termite':
      if (validTarget) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 20);
      else wanderMob(mob, mob.speed, dt);
      break;
    case 'spider': case 'sewerSpider':
      if (validTarget) {
        moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 80);
        if (mob.abilityTimer <= 0) {
          mob.abilityTimer = 3.4;
          createEffect({
            type: 'webTrap', ownerType: 'mob', ownerId: mob.id, x: validTarget.x + randomRange(-50, 50),
            y: validTarget.y + randomRange(-50, 50), radius: 50, maxRadius: 50, life: 5,
            interval: 0.3, color: '#d8d0bd', data: { slow: 0.55 }
          });
        }
      } else wanderMob(mob, mob.speed, dt);
      break;
    case 'mosquito':
      if (validTarget) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 14);
      else wanderMob(mob, mob.speed, dt);
      break;
    case 'vineWhip':
      mob.vx = 0; mob.vy = 0;
      mob.armAngle = (mob.armAngle || 0) + dt * 1.6;
      if (validTarget && B.distance(mob.x, mob.y, validTarget.x, validTarget.y) < 170 && mob.contactTimer <= 0) {
        mob.contactTimer = 0.7;
        damagePlayer(validTarget, mob.damage * 0.5, { type: 'mob', entity: mob, name: mob.def.name }, { type: 'contact' });
      }
      break;
    case 'goliath':
      if (validTarget) {
        if (mob.state !== 'charge' && B.distance(mob.x, mob.y, validTarget.x, validTarget.y) < 500 && mob.abilityTimer <= 0) {
          mob.state = 'charge'; mob.stateTimer = 0.9; mob.chargeAngle = Math.atan2(validTarget.y - mob.y, validTarget.x - mob.x); mob.abilityTimer = 5;
        }
        if (mob.state === 'charge') {
          moveMob(mob, mob.x + Math.cos(mob.chargeAngle) * 200, mob.y + Math.sin(mob.chargeAngle) * 200, mob.speed * 2.8, dt);
          if (mob.stateTimer <= 0) mob.state = 'wander';
        } else moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 60);
      } else wanderMob(mob, mob.speed * 0.5, dt);
      break;
    case 'crab':
      if (validTarget) {
        const angle = Math.atan2(validTarget.y - mob.y, validTarget.x - mob.x);
        const strafe = angle + Math.PI / 2;
        const goalX = mob.x + Math.cos(strafe) * 90 + Math.cos(angle) * 60;
        const goalY = mob.y + Math.sin(strafe) * 90 + Math.sin(angle) * 60;
        moveMob(mob, goalX, goalY, mob.speed, dt);
        mob.angle += dt * 4;
      } else wanderMob(mob, mob.speed * 0.5, dt);
      break;
    case 'jellyfish':
      wanderMob(mob, mob.speed, dt);
      if (mob.abilityTimer <= 0) {
        mob.abilityTimer = 3.8;
        createEffect({
          type: 'bossRing', ownerType: 'mob', ownerId: mob.id, x: mob.x, y: mob.y,
          radius: 8, maxRadius: 135, life: 0.8, damage: mob.damage * 0.8, interval: 0.2, color: '#c79cf2'
        });
      }
      break;
    case 'starfishMob':
      wanderMob(mob, mob.speed, dt);
      break;
    case 'bubbleMob':
      mob.x += Math.sin(worldTime + mob.spawnX) * 8 * dt;
      mob.y += Math.cos(worldTime * 0.7 + mob.spawnY) * 12 * dt;
      break;
    case 'spongeMob':
      mob.vx = 0; mob.vy = 0;
      break;
    case 'clam':
      mob.vx = 0; mob.vy = 0;
      break;
    case 'leech':
      if (validTarget) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 3);
      else wanderMob(mob, mob.speed, dt);
      break;
    case 'pufferfish':
      if (validTarget && mob.provoked) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 20);
      else wanderMob(mob, mob.speed, dt);
      break;
    case 'urchin':
      mob.vx = 0; mob.vy = 0;
      break;
    case 'leviathan':
      if (validTarget) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 170);
      else wanderMob(mob, mob.speed * 0.4, dt);
      if (mob.abilityTimer <= 0 && validTarget) {
        mob.abilityTimer = 3.6;
        const angle = Math.random() * Math.PI * 2;
        const tx = mob.x + Math.cos(angle) * 170;
        const ty = mob.y + Math.sin(angle) * 170;
        createEffect({
          type: 'tentacleSlam', ownerType: 'mob', ownerId: mob.id, x: tx, y: ty,
          radius: 115, maxRadius: 115, life: 1.1, damage: mob.damage * 1.1, interval: 0.1,
          color: '#7bd2cf', data: { telegraph: 0.7 }
        });
        createProjectile({
          ownerType: 'mob', ownerId: mob.id, x: mob.x, y: mob.y,
          vx: Math.cos(angle) * 240, vy: Math.sin(angle) * 240,
          radius: 18, damage: mob.damage * 0.65, life: 0.9, color: '#7bd2cf', type: 'tentacle'
        });
      }
      break;
    case 'cockroach':
      if (mob.hp / mob.maxHp < 0.3) {
        if (validTarget) moveMob(mob, mob.x - (validTarget.x - mob.x), mob.y - (validTarget.y - mob.y), mob.speed * 2, dt);
        mob.hp = Math.min(mob.maxHp, mob.hp + mob.maxHp * 0.08 * dt);
      } else if (validTarget) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 20);
      else wanderMob(mob, mob.speed, dt);
      break;
    case 'fly':
      mob.wanderAngle = (mob.wanderAngle || Math.random() * 6) + randomRange(-7, 7) * dt;
      moveMob(mob, mob.x + Math.cos(mob.wanderAngle) * 80, mob.y + Math.sin(mob.wanderAngle) * 80, mob.speed, dt);
      break;
    case 'moth':
      if (validTarget && mob.provoked) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 30);
      else wanderMob(mob, mob.speed, dt);
      break;
    case 'silverfish':
      mob.wanderAngle = (mob.wanderAngle || 0) + Math.sin(worldTime * 4 + mob.spawnX) * dt * 3;
      if (validTarget) moveMob(mob, validTarget.x + Math.cos(worldTime * 3) * 50, validTarget.y + Math.sin(worldTime * 3) * 50, mob.speed, dt, 10);
      else moveMob(mob, mob.x + Math.cos(mob.wanderAngle) * 100, mob.y + Math.sin(mob.wanderAngle) * 100, mob.speed, dt);
      break;
    case 'slime':
      mob.wanderAngle = (mob.wanderAngle || 0) + dt;
      if (validTarget) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 15);
      else moveMob(mob, mob.x + Math.cos(mob.wanderAngle) * 80, mob.y + Math.sin(mob.wanderAngle) * 80, mob.speed * 0.6, dt);
      break;
    case 'rat':
      if (validTarget) {
        if (mob.state === 'wander') { mob.state = 'telegraph'; mob.stateTimer = 0.5; mob.chargeAngle = Math.atan2(validTarget.y - mob.y, validTarget.x - mob.x); }
        else if (mob.state === 'telegraph' && mob.stateTimer <= 0) { mob.state = 'lunge'; mob.stateTimer = 0.3; }
        else if (mob.state === 'lunge') {
          moveMob(mob, mob.x + Math.cos(mob.chargeAngle) * 150, mob.y + Math.sin(mob.chargeAngle) * 150, mob.speed * 3, dt);
          if (mob.stateTimer <= 0) { mob.state = 'wander'; mob.stateTimer = 1.2; }
        } else moveMob(mob, validTarget.x, validTarget.y, mob.speed * 0.55, dt, 40);
      } else wanderMob(mob, mob.speed, dt);
      break;
    case 'helBeetle':
      if (validTarget) {
        if (mob.state !== 'charge' && B.distance(mob.x, mob.y, validTarget.x, validTarget.y) < 650 && mob.abilityTimer <= 0) {
          mob.state = 'charge'; mob.stateTimer = 1; mob.chargeAngle = Math.atan2(validTarget.y - mob.y, validTarget.x - mob.x); mob.abilityTimer = 5.5;
        }
        if (mob.state === 'charge') {
          moveMob(mob, mob.x + Math.cos(mob.chargeAngle) * 180, mob.y + Math.sin(mob.chargeAngle) * 180, mob.speed * 3.2, dt);
          if (mob.stateTimer <= 0) mob.state = 'wander';
        } else moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 100);
        if (mob.summonTimer <= 0) {
          mob.summonTimer = 8;
          for (let i = 0; i < 3; i++) spawnMob(i % 2 ? 'sewerSpider' : 'cockroach', mob.x + randomRange(-80, 80), mob.y + randomRange(-80, 80), Math.max(0, mob.rarityIndex - 2));
          pushEvent('summon', mob.x, mob.y, null, 'OVERLORD CALLS', '#c14a37');
        }
      } else wanderMob(mob, mob.speed * 0.5, dt);
      break;
    case 'segmentOnly':
      wanderMob(mob, mob.speed, dt);
      break;
    default:
      if (validTarget && mob.provoked) moveMob(mob, validTarget.x, validTarget.y, mob.speed, dt, 20);
      else wanderMob(mob, mob.speed, dt);
      break;
  }

  // A few aggressive behaviours support multi-hit contact on their own timer.
  if (mob.defId === 'vineWhip') mob.angle = mob.armAngle || 0;
  if (mob.defId === 'sandstorm' && mob.contactTimer <= 0) mob.contactTimer = 0.22;
  if (mob.defId === 'pufferfish' && mob.expandedUntil > worldTime) mob.radius = B.getMobStats(mob.defId, mob.rarityIndex).radius * 2.5;
}

// ---------------------------------------------------------------------------
// Collisions and interactions
// ---------------------------------------------------------------------------

function rebuildDynamicGrid() {
  dynamicGrid.clear();
  for (const player of players.values()) {
    if (!player.alive) continue;
    player._netType = 'player';
    dynamicGrid.insert(player, player.x, player.y, B.PLAYER.RADIUS);
  }
  for (const mob of mobs.values()) {
    mob._netType = 'mob';
    dynamicGrid.insert(mob, mob.x, mob.y, mob.radius);
  }
  for (const projectile of projectiles.values()) {
    projectile._netType = 'projectile';
    dynamicGrid.insert(projectile, projectile.x, projectile.y, projectile.radius);
  }
  for (const effect of effects.values()) {
    effect._netType = 'effect';
    dynamicGrid.insert(effect, effect.x, effect.y, effect.radius);
  }
  for (const pickup of pickups.values()) {
    pickup._netType = 'pickup';
    dynamicGrid.insert(pickup, pickup.x, pickup.y, 8);
  }
  for (const summon of summons.values()) {
    summon._netType = 'summon';
    dynamicGrid.insert(summon, summon.x, summon.y, summon.radius);
  }
}

function handlePetalMobCollisions() {
  for (const player of players.values()) {
    if (!player.alive) continue;
    for (const entry of player.petalWorld) {
      const petal = entry.petal;
      if (!petal || petal.hp <= 0) continue;
      const data = entry.data;
      const s = data.stats;
      for (const point of entry.points) {
        const candidates = dynamicGrid.queryCircleRaw(point.x, point.y, entry.radius + 100);
        for (const mob of candidates) {
          if (mob._netType !== 'mob' || mob.dead) continue;
          const segIndex = mob.segments ? findHitSegment(mob, point.x, point.y, entry.radius) : 0;
          if (segIndex < 0) continue;
          const targetX = mob.segments ? mob.segments[segIndex].x : mob.x;
          const targetY = mob.segments ? mob.segments[segIndex].y : mob.y;
          const targetRadius = mob.segments ? mob.radius * 0.62 : mob.radius;
          if (dist2(point.x, point.y, targetX, targetY) > (entry.radius + targetRadius) ** 2) continue;
          const key = mob.id + ':' + segIndex + ':' + point.grain;
          const interval = s.hitInterval || B.PLAYER.PETAL_COLLISION_RATE;
          const last = petal.hitCooldowns.get(key) || -99;
          if (worldTime - last < interval) continue;
          petal.hitCooldowns.set(key, worldTime);
          let damage = s.damage;
          if (petal.petalId === 'coral') damage *= entry.coralScale;
          if (petal.petalId === 'claw' && mob.hp / mob.maxHp > (s.critHpThreshold || 0.8)) damage *= 1 + (s.critBonus || 0.6);
          if (petal.petalId === 'sand' && mob.armor <= 0) damage *= 1 + (s.unarmoredBonus || 0.75);
          const dealt = damageMob(mob, damage, player, {
            hitX: targetX, hitY: targetY, segmentIndex: mob.segments ? segIndex : undefined,
            armorPierce: s.armorPierce || 0, hitRadius: entry.radius
          });
          if (dealt > 0) {
            applyPetalHitEffects(player, petal, data, mob, targetX, targetY);
            if (s.knockback && !mob.dead) {
              const angle = Math.atan2(targetY - player.y, targetX - player.x);
              const force = s.knockback * (mob.boss ? 0.16 : 0.42);
              mob.x += Math.cos(angle) * force;
              mob.y += Math.sin(angle) * force;
              if (mob.segments) {
                for (const segment of mob.segments) {
                  segment.x += Math.cos(angle) * force * 0.5;
                  segment.y += Math.sin(angle) * force * 0.5;
                }
              }
            }
          }
          const petalDamage = mob.damage * 0.28 * (mob.def.petalDamageMultiplier || 1) * (player.defense ? 0.55 : 1);
          damagePetal(player, petal, petalDamage, mob, data);
          if (petal.hp <= 0) break;
        }
        if (petal.hp <= 0) break;
      }
    }
  }
}

function handleMobPlayerCollisions() {
  for (const player of players.values()) {
    if (!player.alive) continue;
    const candidates = dynamicGrid.queryCircle(player.x, player.y, B.PLAYER.RADIUS + 140);
    for (const mob of candidates) {
      if (mob._netType !== 'mob' || mob.dead) continue;
      const solidKinds = ['boulder', 'cactusMob', 'jungleBush', 'sporeBarrel', 'vineWhip', 'seaSponge'];
      if (!mob.segments && solidKinds.includes(mob.defId)) {
        const dx = player.x - mob.x;
        const dy = player.y - mob.y;
        const distance = Math.hypot(dx, dy);
        const minimum = B.PLAYER.RADIUS + mob.radius;
        if (distance < minimum) {
          const nx = distance > 0.001 ? dx / distance : 1;
          const ny = distance > 0.001 ? dy / distance : 0;
          player.x = mob.x + nx * minimum;
          player.y = mob.y + ny * minimum;
          player.vx *= 0.3;
          player.vy *= 0.3;
        }
      }
      let hit = false;
      let contactX = mob.x;
      let contactY = mob.y;
      if (mob.segments) {
        for (const segment of mob.segments) {
          if (dist2(player.x, player.y, segment.x, segment.y) < (B.PLAYER.RADIUS + mob.radius * 0.62) ** 2) { hit = true; contactX = segment.x; contactY = segment.y; break; }
        }
      } else if (dist2(player.x, player.y, mob.x, mob.y) < (B.PLAYER.RADIUS + mob.radius) ** 2) hit = true;
      if (!hit) continue;
      let ignoreInvulnerability = false;
      if (mob.defId === 'sandstorm') {
        if ((mob.nextContact || 0) > worldTime) continue;
        mob.nextContact = worldTime + 0.24;
        ignoreInvulnerability = true;
      }
      let damage = mob.damage * 0.6;
      if (mob.defId === 'pufferfish' && mob.expandedUntil > worldTime) damage *= 1.8;
      if (mob.defId === 'sandstorm') damage *= 0.4;
      if (player.defense) damage *= 0.65;
      const dealt = damagePlayer(player, damage, { type: 'mob', entity: mob, name: mob.def.name }, { type: 'contact', ignoreInvulnerability });
      if (dealt > 0) {
        if (mob.defId === 'fireAnt') { player.burnUntil = Math.max(player.burnUntil, worldTime + 2.5); player.burnDps = Math.max(player.burnDps, mob.damage * 0.18); }
        if (mob.defId === 'mosquito') mob.hp = Math.min(mob.maxHp, mob.hp + dealt * 0.5);
        if (mob.defId === 'leech') { player.leechUntil = Math.max(player.leechUntil, worldTime + 1.7); player.leechDps = Math.max(player.leechDps, mob.damage * 0.23); }
        if (mob.defId === 'tumbleweed' && !player.mods.rootActive) {
          const angle = Math.atan2(player.y - mob.y, player.x - mob.x);
          player.vx += Math.cos(angle) * 260;
          player.vy += Math.sin(angle) * 260;
        }
        if (mob.boss && !player.mods.rootActive) {
          const angle = Math.atan2(player.y - mob.y, player.x - mob.x);
          player.vx += Math.cos(angle) * 380;
          player.vy += Math.sin(angle) * 380;
        }
        if (mob.defId === 'vineWhip') player.poisonDps = Math.max(player.poisonDps, 2);
        pushEvent('knockback', contactX, contactY, null, '', '#ffcf70');
      }
      if (player.hp <= 0) break;
    }
  }
}

function handlePetalPetalCollisions() {
  const list = [...players.values()].filter(p => p.alive && B.BIOMES[B.getBiomeAt(p.x, p.y)].pvp);
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (a.isBot || b.isBot) continue; // bots and players never clash petals
      if (a.squadId && a.squadId === b.squadId) continue;
      if (dist2(a.x, a.y, b.x, b.y) > 460 * 460) continue;
      for (const pa of a.petalWorld) {
        if (pa.petal.hp <= 0) continue;
        for (const pb of b.petalWorld) {
          if (pb.petal.hp <= 0) continue;
          for (const pointA of pa.points) {
            for (const pointB of pb.points) {
              if (dist2(pointA.x, pointA.y, pointB.x, pointB.y) > (pa.radius + pb.radius) ** 2) continue;
              const keyA = 'pvp:' + pb.petal.uid;
              const keyB = 'pvp:' + pa.petal.uid;
              if (worldTime - (pa.petal.hitCooldowns.get(keyA) || -99) < 0.5) continue;
              pa.petal.hitCooldowns.set(keyA, worldTime);
              pb.petal.hitCooldowns.set(keyB, worldTime);
              damagePetal(a, pa.petal, pb.data.stats.damage * 0.45, b, pa.data);
              damagePetal(b, pb.petal, pa.data.stats.damage * 0.45, a, pb.data);
              pushEvent('clash', (pointA.x + pointB.x) / 2, (pointA.y + pointB.y) / 2, null, '', '#ffffff');
              break;
            }
          }
        }
      }
      // Enemy petals can also strike the opposing flower directly.
      for (const entry of b.petalWorld) {
        if (entry.petal.hp <= 0) continue;
        for (const point of entry.points) {
          if (dist2(point.x, point.y, a.x, a.y) < (entry.radius + B.PLAYER.RADIUS) ** 2) {
            const key = 'body:' + b.id;
            if (worldTime - (entry.petal.hitCooldowns.get(key) || -99) > 0.9) {
              entry.petal.hitCooldowns.set(key, worldTime);
              damagePlayer(a, entry.data.stats.damage * 0.35, { type: 'player', entity: b, name: b.name }, { type: 'pvp' });
            }
          }
        }
      }
      for (const entry of a.petalWorld) {
        if (entry.petal.hp <= 0) continue;
        for (const point of entry.points) {
          if (dist2(point.x, point.y, b.x, b.y) < (entry.radius + B.PLAYER.RADIUS) ** 2) {
            const key = 'body:' + a.id;
            if (worldTime - (entry.petal.hitCooldowns.get(key) || -99) > 0.9) {
              entry.petal.hitCooldowns.set(key, worldTime);
              damagePlayer(b, entry.data.stats.damage * 0.35, { type: 'player', entity: a, name: a.name }, { type: 'pvp' });
            }
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Projectile and effect updates
// ---------------------------------------------------------------------------

function updateProjectiles(dt) {
  for (const projectile of [...projectiles.values()]) {
    projectile.life -= dt;
    if (projectile.life <= 0) { projectiles.delete(projectile.id); continue; }
    if (projectile.boomerang) {
      const age = projectile.maxLife - projectile.life;
      if (age > 0.55) {
        const owner = players.get(projectile.ownerId);
        const tx = owner ? owner.x : projectile.originX;
        const ty = owner ? owner.y : projectile.originY;
        const angle = Math.atan2(ty - projectile.y, tx - projectile.x);
        const speed = Math.hypot(projectile.vx, projectile.vy);
        projectile.vx += Math.cos(angle) * speed * dt * 3;
        projectile.vy += Math.sin(angle) * speed * dt * 3;
      }
    }
    if (projectile.homing) {
      const target = nearestMobTo(projectile.x, projectile.y, 260);
      if (target) {
        const angle = Math.atan2(target.y - projectile.y, target.x - projectile.x);
        const speed = Math.hypot(projectile.vx, projectile.vy);
        projectile.vx += (Math.cos(angle) * speed - projectile.vx) * dt * 3;
        projectile.vy += (Math.sin(angle) * speed - projectile.vy) * dt * 3;
      }
    }
    projectile.x += projectile.vx * dt;
    projectile.y += projectile.vy * dt;
    if (!projectile.noWall && !isPositionFree(projectile.x, projectile.y, Math.max(2, projectile.radius * 0.4))) {
      if (projectile.explosionRadius) explodeProjectile(projectile);
      projectiles.delete(projectile.id);
      continue;
    }
    if (projectile.ownerType === 'player') {
      let hitSomething = false;
      for (const mob of dynamicGrid.queryCircle(projectile.x, projectile.y, projectile.radius + 100)) {
        if (mob._netType !== 'mob' || mob.dead || projectile.hitIds.has(mob.id)) continue;
        const segIndex = mob.segments ? findHitSegment(mob, projectile.x, projectile.y, projectile.radius) : 0;
        const tx = mob.segments && segIndex >= 0 ? mob.segments[segIndex].x : mob.x;
        const ty = mob.segments && segIndex >= 0 ? mob.segments[segIndex].y : mob.y;
        const tr = mob.segments ? mob.radius * 0.62 : mob.radius;
        if (dist2(projectile.x, projectile.y, tx, ty) > (projectile.radius + tr) ** 2) continue;
        if (mob.defId === 'scarab') {
          const incoming = Math.atan2(-projectile.vy, -projectile.vx);
          const toProjectile = Math.atan2(projectile.y - mob.y, projectile.x - mob.x);
          let diff = Math.abs(Math.atan2(Math.sin(toProjectile - mob.facing), Math.cos(toProjectile - mob.facing)));
          if (diff < Math.PI * 0.45) {
            projectile.vx *= -0.7;
            projectile.vy *= -0.7;
            projectile.ownerType = 'mob';
            projectile.ownerId = mob.id;
            pushEvent('block', mob.x, mob.y, null, 'DEFLECT', '#d4a633');
            hitSomething = true;
            break;
          }
        }
        projectile.hitIds.add(mob.id);
        damageMob(mob, projectile.damage, players.get(projectile.ownerId), {
          hitX: tx, hitY: ty, segmentIndex: mob.segments ? segIndex : undefined, projectile: true
        });
        if (projectile.regenReduction) mob.regenReductionUntil = worldTime + 3;
        if (projectile.poison) applyStatusToMob(mob, 'poison', projectile.poison, 3);
        if (projectile.burn) applyStatusToMob(mob, 'burn', projectile.burn, 3);
        if (projectile.explosionRadius) explodeProjectile(projectile);
        hitSomething = true;
        if (projectile.pierce > 0) { projectile.pierce--; } else { projectiles.delete(projectile.id); break; }
      }
      if (!projectiles.has(projectile.id)) continue;
      if (!hitSomething) {
        for (const other of dynamicGrid.queryCircle(projectile.x, projectile.y, projectile.radius + 80)) {
          if (other._netType !== 'player' || other.id === projectile.ownerId || !other.alive) continue;
          if (other.isBot) continue;
          const owner = players.get(projectile.ownerId);
          if (!owner || owner.isBot) continue;
          if (projectile.squadId && other.squadId === projectile.squadId) continue;
          if (!B.BIOMES[B.getBiomeAt(other.x, other.y)].pvp) continue;
          if (dist2(projectile.x, projectile.y, other.x, other.y) > (projectile.radius + B.PLAYER.RADIUS) ** 2) continue;
          damagePlayer(other, projectile.damage * 0.6, { type: 'player', entity: owner, name: owner ? owner.name : 'Unknown' }, { type: 'pvp' });
          projectiles.delete(projectile.id);
          break;
        }
      }
    } else {
      // Mob projectiles are intercepted by orbiting petals first.
      let intercepted = false;
      const nearbyPlayers = dynamicGrid.queryCircleRaw(projectile.x, projectile.y, 280)
        .filter(entity => entity._netType === 'player' && entity.alive)
        .map(entity => players.get(entity.id))
        .filter(Boolean);
      for (const player of nearbyPlayers) {
        if (dist2(projectile.x, projectile.y, player.x, player.y) > 260 * 260) continue;
        for (const entry of player.petalWorld) {
          if (entry.petal.hp <= 0) continue;
          for (const point of entry.points) {
            if (dist2(projectile.x, projectile.y, point.x, point.y) > (projectile.radius + entry.radius) ** 2) continue;
            damagePetal(player, entry.petal, projectile.damage * 0.85, projectile, entry.data);
            pushEvent('block', point.x, point.y, null, '', '#b8f4ff');
            intercepted = true;
            break;
          }
          if (intercepted) break;
        }
        if (intercepted) break;
      }
      if (intercepted) { projectiles.delete(projectile.id); continue; }
      for (const player of nearbyPlayers) {
        if (dist2(projectile.x, projectile.y, player.x, player.y) > (projectile.radius + B.PLAYER.RADIUS) ** 2) continue;
        damagePlayer(player, projectile.damage, { type: 'mob', entity: mobs.get(projectile.ownerId), name: (mobs.get(projectile.ownerId) || {}).def ? mobs.get(projectile.ownerId).def.name : 'Creature' }, { type: 'projectile' });
        if (projectile.poison) { player.poisonUntil = Math.max(player.poisonUntil, worldTime + 3); player.poisonDps = Math.max(player.poisonDps, projectile.poison * 0.35); }
        if (projectile.burn) { player.burnUntil = Math.max(player.burnUntil, worldTime + 2.5); player.burnDps = Math.max(player.burnDps, projectile.burn * 0.35); }
        projectiles.delete(projectile.id);
        break;
      }
    }
  }
}

function explodeProjectile(projectile) {
  const owner = players.get(projectile.ownerId);
  if (!owner) return;
  createEffect({
    type: 'explosion', ownerType: 'player', ownerId: owner.id, squadId: owner.squadId,
    x: projectile.x, y: projectile.y, radius: projectile.explosionRadius,
    maxRadius: projectile.explosionRadius, life: 0.5, damage: 0,
    interval: 999, color: '#ff8a36', data: { visualOnly: true }
  });
  for (const mob of dynamicGrid.queryCircle(projectile.x, projectile.y, projectile.explosionRadius + 40)) {
    if (mob._netType === 'mob' && !mob.dead && dist2(projectile.x, projectile.y, mob.x, mob.y) < (projectile.explosionRadius + mob.radius) ** 2) {
      damageMob(mob, projectile.explosionDamage, owner, { hitX: mob.x, hitY: mob.y, trueDamage: true });
    }
  }
}

function updateEffects(dt) {
  for (const effect of [...effects.values()]) {
    effect.life -= dt;
    effect.nextTick -= dt;
    const progress = 1 - Math.max(0, effect.life) / effect.maxLife;
    if (effect.type === 'shockwave' || effect.type === 'bossRing') effect.radius = B.lerp(8, effect.maxRadius, progress);
    if (effect.life <= 0) { effects.delete(effect.id); continue; }
    const shouldTick = effect.nextTick <= 0;
    if (shouldTick) {
      effect.nextTick = effect.interval;
      if (effect.type === 'pollenCloud') {
        for (const mob of dynamicGrid.queryCircle(effect.x, effect.y, effect.radius)) {
          if (mob._netType === 'mob' && !mob.dead) damageMob(mob, effect.damage, players.get(effect.ownerId), { hitX: mob.x, hitY: mob.y, trueDamage: true });
        }
      } else if (effect.type === 'webTrap') {
        for (const entity of dynamicGrid.queryCircle(effect.x, effect.y, effect.radius)) {
          if (effect.ownerType === 'player' && entity._netType === 'mob') applyStatusToMob(entity, 'slow', effect.data.slow || 0.5, 0.5);
          if (effect.ownerType === 'mob' && entity._netType === 'player') {
            const p = players.get(entity.id);
            if (p) { p.stunUntil = Math.max(p.stunUntil, worldTime + 0.2); p.vx *= 0.75; p.vy *= 0.75; }
          }
        }
      } else if (effect.type === 'gravityWell') {
        for (const mob of dynamicGrid.queryCircle(effect.x, effect.y, effect.radius)) {
          if (mob._netType !== 'mob' || mob.boss) continue;
          const dx = effect.x - mob.x;
          const dy = effect.y - mob.y;
          const d = Math.hypot(dx, dy) || 1;
          mob.x += (dx / d) * effect.data.force * dt;
          mob.y += (dy / d) * effect.data.force * dt;
        }
      } else if (effect.type === 'shockwave') {
        for (const mob of dynamicGrid.queryCircle(effect.x, effect.y, effect.radius)) {
          if (mob._netType !== 'mob' || mob.dead || effect.hitIds.has(mob.id)) continue;
          if (dist2(effect.x, effect.y, mob.x, mob.y) > effect.radius * effect.radius) continue;
          effect.hitIds.add(mob.id);
          damageMob(mob, effect.damage, players.get(effect.ownerId), { hitX: mob.x, hitY: mob.y, trueDamage: true });
          const angle = Math.atan2(mob.y - effect.y, mob.x - effect.x);
          mob.x += Math.cos(angle) * (effect.data.knockback || 30) * 0.4;
          mob.y += Math.sin(angle) * (effect.data.knockback || 30) * 0.4;
        }
      } else if (effect.type === 'bossRing') {
        for (const player of players.values()) {
          if (!player.alive || effect.hitIds.has(player.id)) continue;
          if (dist2(effect.x, effect.y, player.x, player.y) > effect.radius * effect.radius) continue;
          effect.hitIds.add(player.id);
          damagePlayer(player, effect.damage, { type: 'mob', entity: mobs.get(effect.ownerId), name: 'Boss' }, { type: 'shock' });
        }
      } else if (effect.type === 'explosion') {
        if (effect.data.instant) {
          effect.data.instant = false;
          for (const mob of dynamicGrid.queryCircle(effect.x, effect.y, effect.radius)) {
            if (mob._netType === 'mob' && !mob.dead) damageMob(mob, effect.damage, players.get(effect.ownerId), { hitX: mob.x, hitY: mob.y, trueDamage: true });
          }
        }
      } else if (effect.type === 'tentacleSlam') {
        if (progress > (effect.data.telegraph || 0.6) && !effect.hitIds.has('slam')) {
          effect.hitIds.add('slam');
          for (const player of players.values()) {
            if (player.alive && dist2(effect.x, effect.y, player.x, player.y) < effect.radius * effect.radius) {
              damagePlayer(player, effect.damage, { type: 'mob', entity: mobs.get(effect.ownerId), name: 'Leviathan' }, { type: 'slam' });
            }
          }
        }
      } else if (effect.type === 'poisonCloud') {
        for (const player of players.values()) {
          if (!player.alive) continue;
          if (dist2(effect.x, effect.y, player.x, player.y) > effect.radius * effect.radius) continue;
          damagePlayer(player, effect.damage, { type: 'environment' }, { type: 'poison', dot: true, ignoreInvulnerability: true });
        }
      }
    }
  }
}

function updateSummons(dt) {
  for (const summon of [...summons.values()]) {
    const owner = players.get(summon.ownerId);
    if (!owner || !owner.alive) { summons.delete(summon.id); continue; }
    summon.life -= dt;
    if (summon.life <= 0) { summons.delete(summon.id); continue; }
    summon.attackTimer -= dt;
    const target = nearestMobTo(summon.x, summon.y, 520);
    if (target) {
      const d = B.distance(summon.x, summon.y, target.x, target.y);
      if (d > target.radius + summon.radius + 5) {
        const angle = Math.atan2(target.y - summon.y, target.x - summon.x);
        summon.x += Math.cos(angle) * summon.speed * dt;
        summon.y += Math.sin(angle) * summon.speed * dt;
        summon.angle = angle;
      } else if (summon.attackTimer <= 0) {
        summon.attackTimer = summon.kind === 'tornado' ? 0.35 : 0.7;
        if (summon.kind === 'tornado') {
          for (const mob of dynamicGrid.queryCircle(summon.x, summon.y, summon.radius + 30)) {
            if (mob._netType === 'mob') damageMob(mob, summon.damage * 0.55, owner, { hitX: mob.x, hitY: mob.y, trueDamage: true });
          }
        } else {
          damageMob(target, summon.damage, owner, { hitX: target.x, hitY: target.y });
        }
        pushEvent('summonHit', summon.x, summon.y, summon.damage, '', '#8fffe2');
      }
    } else {
      const d = B.distance(summon.x, summon.y, owner.x, owner.y);
      if (d > 90) {
        const angle = Math.atan2(owner.y - summon.y, owner.x - summon.x);
        summon.x += Math.cos(angle) * summon.speed * dt;
        summon.y += Math.sin(angle) * summon.speed * dt;
        summon.angle = angle;
      } else if (summon.kind === 'tornado') {
        summon.x += Math.cos(worldTime + summon.id.length) * 40 * dt;
        summon.y += Math.sin(worldTime * 1.3) * 40 * dt;
      }
    }
    resolveStaticCollisions(summon, summon.radius * 0.5);
  }
}

function updatePickups(dt) {
  for (const pickup of [...pickups.values()]) {
    pickup.ttl -= dt;
    if (pickup.ttl <= 0) { pickups.delete(pickup.id); continue; }
    pickup.x += pickup.vx * dt;
    pickup.y += pickup.vy * dt;
    pickup.vx *= Math.max(0, 1 - dt * 4);
    pickup.vy *= Math.max(0, 1 - dt * 4);
    let collected = false;
    for (const player of players.values()) {
      if (!player.alive) continue;
      if (!canSeePickup(player, pickup)) continue;
      const baseRadius = 70;
      const pickupRadius = baseRadius * (player.mods.pickupMultiplier || 1);
      const d2 = dist2(pickup.x, pickup.y, player.x, player.y);
      if (d2 < pickupRadius * pickupRadius) {
        const d = Math.max(1, Math.sqrt(d2));
        const pull = 360;
        pickup.x += ((player.x - pickup.x) / d) * pull * dt;
        pickup.y += ((player.y - pickup.y) / d) * pull * dt;
      }
      if (d2 < 32 * 32) {
        if (pickup.type === 'xp') {
          addXp(player, pickup.value);
          pushEvent('xp', player.x, player.y, pickup.value, '+' + pickup.value + ' XP', '#8ee8ff');
          pickups.delete(pickup.id);
          collected = true;
        } else if (pickup.type === 'petal') {
          if (addPetalToInventory(player, pickup.petalId, pickup.rarityIndex)) {
            sendInventory(player);
            const socket = io.sockets.sockets.get(player.socketId);
            if (socket) socket.emit('toast', { text: 'Picked up ' + B.getRarity(pickup.rarityIndex).name + ' ' + B.PETAL_BY_ID[pickup.petalId].name, color: B.getRarity(pickup.rarityIndex).color });
            pickups.delete(pickup.id);
            collected = true;
          }
        }
        break;
      }
    }
    if (collected) continue;
    resolveStaticCollisions(pickup, 4);
  }
}

// ---------------------------------------------------------------------------
// AI bot flowers
// ---------------------------------------------------------------------------

const BOT_NAMES = [
  'Petal', 'Bloo', 'Sunn', 'Fern', 'Moss', 'Thorn', 'Lila', 'Bud', 'Poppy', 'Ivy',
  'Nova', 'Zinnia', 'Aster', 'Cosmo', 'Dahlia', 'Wren', 'Sol', 'Luna', 'Ember', 'Frost'
];

function botPowerScore(player) {
  let score = (player.level || 1) * 2;
  for (const petal of player.active) if (petal) score += (petal.rarityIndex + 1) * 9;
  return score;
}

function createBotSquad(biomeId) {
  let code;
  do { code = (nextSquadCode++).toString(36).toUpperCase().padStart(4, '0'); }
  while ([...squads.values()].some(s => s.code === code));
  const squad = { id: nextId('q'), code, leader: null, members: new Set(), created: worldTime, isBotSquad: true, biome: biomeId };
  squads.set(squad.id, squad);
  return squad;
}

function createBots() {
  let serial = 0;
  for (const biome of BIOME_LIST_FALLBACK()) {
    const squad = createBotSquad(biome.id);
    const botsInBiome = [];
    for (let i = 0; i < B.SPAWNING.BOT_COUNT_PER_BIOME; i++) {
      serial++;
      const level = Math.min(30, 1 + biome.difficulty * 2 + Math.floor(Math.random() * 3));
      const angle = Math.random() * Math.PI * 2;
      const dist = 120 + Math.random() * 500;
      const rarityBase = clamp(biome.difficulty - 1, 0, 6);
      const bot = {
        id: nextId('b'),
        socketId: null,
        isBot: true,
        name: BOT_NAMES[(serial - 1) % BOT_NAMES.length] + '-' + serial,
        color: pick(['#f4a6c1', '#ffe65d', '#7eef6d', '#6fdcff', '#c98cff', '#ff8a63']),
        x: clamp(biome.center.x + Math.cos(angle) * dist, 160, B.WORLD.SIZE - 160),
        y: clamp(biome.center.y + Math.sin(angle) * dist, 160, B.WORLD.SIZE - 160),
        vx: 0, vy: 0, angle: Math.random() * TAU_SAFE(), aimAngle: 0,
        input: { moveX: 0, moveY: 0, attack: false, defense: false, aimAngle: 0 },
        viewW: 1600, viewH: 900,
        hp: 100, maxHp: 100, shield: 0,
        level, xp: 0, xpNext: B.xpForLevel(level), totalXp: level * 120,
        alive: true, respawnAt: 0, invulnUntil: worldTime + 3,
        lastDamageTime: -99, attack: false, defense: false, wasAttack: false, wasDefense: false,
        petalAngle: Math.random() * Math.PI * 2, orbitDirection: 1,
        active: new Array(B.PLAYER.INVENTORY_ACTIVE).fill(null),
        reserve: new Array(B.PLAYER.INVENTORY_RESERVE).fill(null),
        selected: 0, squadId: null, kills: 0, deaths: 0, bossKills: 0, craftLuck: 0,
        spongeStored: 0, acidAccumulator: 0, burnUntil: 0, burnDps: 0,
        poisonUntil: 0, poisonDps: 0, leechUntil: 0, leechDps: 0,
        regenAccumulator: 0, lastChat: -99, joinedAt: worldTime,
        mods: {}, petalWorld: [], petalViews: [], lastMoveMagnitude: 0, stunUntil: 0,
        portalCooldownUntil: 0, thinkAt: Math.random() * 0.5,
        homeBiome: biome.id, homeX: biome.center.x, homeY: biome.center.y,
        waypointX: biome.center.x, waypointY: biome.center.y,
        sideStep: 1, lastThinkX: 0, lastThinkY: 0, powerScore: 0
      };
      const pool = Object.values(B.PETAL_BY_ID).filter(p => (p.biome || 'garden') === biome.id);
      const fallbackPool = Object.values(B.PETAL_BY_ID);
      const usable = pool.length >= 10 ? pool : fallbackPool;
      const unlocked = B.getUnlockedSlots(level);
      for (let slot = 0; slot < unlocked; slot++) {
        const rarityIndex = clamp(rarityBase + Math.floor(Math.random() * 3) - 1, 0, 7);
        bot.active[slot] = makePetalInstance(pick(usable).id, rarityIndex);
      }
      for (let slot = 0; slot < 8; slot++) {
        const rarityIndex = clamp(rarityBase + Math.floor(Math.random() * 3) - 1, 0, 7);
        bot.reserve[slot] = makePetalInstance(pick(usable).id, rarityIndex);
      }
      players.set(bot.id, bot);
      recalcPlayer(bot);
      bot.hp = bot.maxHp;
      bot.powerScore = botPowerScore(bot);
      botsInBiome.push(bot);
    }
    // Three bots form a ready-made zone squad; the fourth is a friendly loner who
    // will happily join a human squad so nobody is ever alone in a hard zone.
    botsInBiome.slice(0, 3).forEach((bot, index) => {
      bot.squadId = squad.id;
      squad.members.add(bot.id);
      if (index === 0) squad.leader = bot.id;
    });
    squad.leader = squad.leader || botsInBiome[0].id;
  }
}

function BIOME_LIST_FALLBACK() { return B.BIOME_LIST; }
function TAU_SAFE() { return Math.PI * 2; }

function updateBot(bot, dt) {
  if (!bot.alive) return;
  if (worldTime < bot.thinkAt) return;
  bot.thinkAt = worldTime + 0.42;
  const hpRatio = bot.maxHp > 0 ? bot.hp / bot.maxHp : 1;
  let targetX = bot.waypointX;
  let targetY = bot.waypointY;
  let goalMob = null;
  let followingHuman = null;

  const squad = bot.squadId ? squads.get(bot.squadId) : null;
  if (squad) {
    for (const memberId of squad.members) {
      const member = players.get(memberId);
      if (member && !member.isBot && member.alive) { followingHuman = member; break; }
    }
  }

  const superMob = activeSuper && mobs.has(activeSuper.id) && !activeSuper.dead ? activeSuper : null;
  const strongEnough = bot.powerScore >= 45;
  if (superMob && strongEnough && Math.random() < 0.85) {
    goalMob = superMob;
    const d = B.distance(bot.x, bot.y, superMob.x, superMob.y);
    if (d > 3800 && worldTime >= (bot.travelCooldownUntil || 0)) botTravelTo(bot, superMob.x, superMob.y);
  } else if (followingHuman) {
    const nearMob = nearestMobTo(followingHuman.x, followingHuman.y, 650);
    if (nearMob && B.distance(bot.x, bot.y, nearMob.x, nearMob.y) < 1200) goalMob = nearMob;
    else { targetX = followingHuman.x + 70; targetY = followingHuman.y + 40; }
  } else {
    goalMob = nearestMobTo(bot.x, bot.y, 950);
  }

  let desiredX = targetX;
  let desiredY = targetY;
  let attackRange = 0;
  if (goalMob) {
    desiredX = goalMob.x;
    desiredY = goalMob.y;
    attackRange = (goalMob.boss ? 300 : 230) + (goalMob.radius || 20);
  } else {
    const wdx = bot.waypointX - bot.x;
    const wdy = bot.waypointY - bot.y;
    if (Math.hypot(wdx, wdy) < 140) {
      bot.waypointX = clamp(bot.homeX + randomRange(-1500, 1500), 160, B.WORLD.SIZE - 160);
      bot.waypointY = clamp(bot.homeY + randomRange(-1500, 1500), 160, B.WORLD.SIZE - 160);
    }
    // Occasionally drift toward human players so bots are discoverable partners.
    const human = nearestPlayer(bot.x, bot.y, 2600);
    if (human && Math.random() < 0.45) { desiredX = human.x; desiredY = human.y; }
  }

  // Stuck detection: sidestep around walls instead of pushing forever.
  const moved = B.distance(bot.x, bot.y, bot.lastThinkX || bot.x, bot.lastThinkY || bot.y);
  const wantMove = B.distance(bot.x, bot.y, desiredX, desiredY) > 60;
  if (wantMove && moved < 6 && worldTime > 1) {
    bot.sideStep = -bot.sideStep;
    const dx = desiredX - bot.x;
    const dy = desiredY - bot.y;
    const d = Math.max(1, Math.hypot(dx, dy));
    desiredX = bot.x + (-dy / d) * bot.sideStep * 320 + (dx / d) * 120;
    desiredY = bot.y + (dx / d) * bot.sideStep * 320 + (dy / d) * 120;
  }
  bot.lastThinkX = bot.x;
  bot.lastThinkY = bot.y;

  const dx = desiredX - bot.x;
  const dy = desiredY - bot.y;
  const dist = Math.hypot(dx, dy);
  let moveX = 0;
  let moveY = 0;
  if (goalMob && dist < attackRange * 0.45) {
    const orbit = Math.atan2(dy, dx) + Math.PI / 2 * bot.sideStep;
    moveX = Math.cos(orbit);
    moveY = Math.sin(orbit);
  } else if (dist > 24) {
    moveX = dx / dist;
    moveY = dy / dist;
  }
  bot.input.moveX = moveX;
  bot.input.moveY = moveY;
  bot.input.attack = !!(goalMob && dist < attackRange + 160);
  bot.input.defense = hpRatio < 0.32 || (hpRatio < 0.5 && goalMob && dist < 180);
  if (goalMob) bot.input.aimAngle = Math.atan2(goalMob.y - bot.y, goalMob.x - bot.x);
  else bot.input.aimAngle = Math.atan2(dy, dx);
  bot.powerScore = botPowerScore(bot);
}

function botsSeekHumanSquads() {
  for (const squad of squads.values()) {
    if (!squad.members.size || squad.members.size >= 4) continue;
    let human = null;
    for (const id of squad.members) {
      const member = players.get(id);
      if (member && !member.isBot && member.alive) { human = member; break; }
    }
    if (!human) continue;
    let best = null;
    let bestD = 2800;
    for (const candidate of players.values()) {
      if (!candidate.isBot || candidate.alive === false || candidate.squadId) continue;
      if ((candidate.recruitCooldownUntil || 0) > worldTime) continue;
      const d = B.distance(human.x, human.y, candidate.x, candidate.y);
      if (d < bestD) { bestD = d; best = candidate; }
    }
    if (best) {
      best.squadId = squad.id;
      squad.members.add(best.id);
      best.recruitCooldownUntil = worldTime + 60;
      sendSquadUpdate(squad);
      io.emit('chat', {
        channel: 'system', system: true, from: 'WORLD',
        text: best.name + ' joined ' + human.name + "'s squad!", color: '#72c8ff', time: Date.now()
      });
      if (B.distance(best.x, best.y, human.x, human.y) > 2400) botTravelTo(best, human.x, human.y);
    }
  }
}

// ---------------------------------------------------------------------------
// Mob hitboxes: circle separation so creatures never stack into one clump.
// Bosses and rooted mobs act as anchors; lighter mobs get pushed around them.
// ---------------------------------------------------------------------------

function mobHitboxWeight(mob) {
  if (mob.speed <= 0.01) return 0;
  if (mob.boss) return 0.22;
  if (mob.segments) return 0.7;
  return 1;
}

function mobHitboxRadius(mob) {
  return mob.radius * (mob.segments ? 0.62 : 0.85);
}

function separateMobs() {
  const cellSize = 96;
  const grid = new Map();
  const key = (cx, cy) => cx + ',' + cy;
  for (const mob of mobs.values()) {
    if (mob.dead) continue;
    const k = key(Math.floor(mob.x / cellSize), Math.floor(mob.y / cellSize));
    let cell = grid.get(k);
    if (!cell) { cell = []; grid.set(k, cell); }
    cell.push(mob);
  }
  const pushed = new Set();
  const pushPair = (a, b) => {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const minDist = mobHitboxRadius(a) + mobHitboxRadius(b);
    const d2 = dx * dx + dy * dy;
    if (d2 >= minDist * minDist || d2 < 0.0001) return;
    const w1 = mobHitboxWeight(a);
    const w2 = mobHitboxWeight(b);
    const total = w1 + w2;
    if (total <= 0) return;
    const d = Math.sqrt(d2);
    const overlap = (minDist - d) * 0.55;
    const nx = dx / d;
    const ny = dy / d;
    a.x += nx * overlap * (w1 / total);
    a.y += ny * overlap * (w1 / total);
    b.x -= nx * overlap * (w2 / total);
    b.y -= ny * overlap * (w2 / total);
    pushed.add(a);
    pushed.add(b);
  };
  for (const [k, cell] of grid) {
    const comma = k.indexOf(',');
    const cx = Number(k.slice(0, comma));
    const cy = Number(k.slice(comma + 1));
    for (let i = 0; i < cell.length; i++) {
      for (let j = i + 1; j < cell.length; j++) pushPair(cell[i], cell[j]);
    }
    const right = grid.get(key(cx + 1, cy));
    if (right) for (const a of cell) for (const b of right) pushPair(a, b);
    const below = grid.get(key(cx, cy + 1));
    if (below) for (const a of cell) for (const b of below) pushPair(a, b);
    const belowRight = grid.get(key(cx + 1, cy + 1));
    if (belowRight) for (const a of cell) for (const b of belowRight) pushPair(a, b);
    const belowLeft = grid.get(key(cx - 1, cy + 1));
    if (belowLeft) for (const a of cell) for (const b of belowLeft) pushPair(a, b);
  }
  for (const mob of pushed) resolveStaticCollisions(mob, mob.radius * (mob.segments ? 0.4 : 0.55));
}

// ---------------------------------------------------------------------------
// Main tick
// ---------------------------------------------------------------------------

function updateSpawners(dt) {
  spawnAccumulator += dt;
  if (spawnAccumulator >= 0.4) {
    spawnAccumulator = 0;
    for (const player of players.values()) {
      const spawns = player.isBot ? 1 : 4;
      for (let i = 0; i < spawns; i++) spawnMobsNearPlayer(player);
    }
  }
  if (worldTime >= nextBossAt) {
    nextBossAt = worldTime + B.SPAWNING.BOSS_INTERVAL / 1000;
    spawnBoss();
  }
  if (worldTime >= nextSuperAt) {
    nextSuperAt = worldTime + B.SPAWNING.SUPER_INTERVAL / 1000 + randomRange(-10, 20);
    spawnSuperBoss();
  }
  const nearPlayers = alivePlayersCache || [...players.values()];
  for (const [id, mob] of mobs) {
    if (mob.boss) continue;
    let near = false;
    for (const player of nearPlayers) {
      if (dist2(mob.x, mob.y, player.x, player.y) < B.SPAWNING.DESPAWN_DISTANCE ** 2) { near = true; break; }
    }
    if (!near) mobs.delete(id);
  }
}

function tick() {
  const tickStart = performance.now();
  worldTime += DT;
  tickNumber++;
  alivePlayersCache = [...players.values()];
  for (const player of players.values()) if (player.isBot) updateBot(player, DT);
  botSquadAccumulator += DT;
  if (botSquadAccumulator >= 3) { botSquadAccumulator = 0; botsSeekHumanSquads(); }
  let phaseStart = performance.now();
  for (const player of players.values()) updatePlayer(player, DT);
  updateSummons(DT);
  perfTotals.players += performance.now() - phaseStart;
  phaseStart = performance.now();
  for (const mob of [...mobs.values()]) {
    if (mob.dead) continue;
    updateMobAI(mob, DT);
  }
  perfTotals.mobAI += performance.now() - phaseStart;
  phaseStart = performance.now();
  separateMobs();
  perfTotals.separate += performance.now() - phaseStart;
  phaseStart = performance.now();
  updateSpawners(DT);
  perfTotals.spawners += performance.now() - phaseStart;
  phaseStart = performance.now();
  rebuildDynamicGrid();
  handlePetalMobCollisions();
  handleMobPlayerCollisions();
  handlePetalPetalCollisions();
  perfTotals.collisions += performance.now() - phaseStart;
  phaseStart = performance.now();
  updateProjectiles(DT);
  updateEffects(DT);
  updatePickups(DT);
  perfTotals.projectilesEffects += performance.now() - phaseStart;
  rebuildDynamicGrid();
  if (combatEvents.length > 120) combatEvents.splice(0, combatEvents.length - 120);
  phaseStart = performance.now();
  emitSnapshots();
  perfTotals.snapshots += performance.now() - phaseStart;

  perfTotals.ticks++;
  perfTotals.total += performance.now() - tickStart;
  bossListAccumulator += DT;
  if (bossListAccumulator >= 1) {
    bossListAccumulator = 0;
    bossList = [...mobs.values()].filter(mob => mob.boss && mob.rarityIndex >= 6).map(mob => ({
      id: mob.id, name: mob.def.name, rarity: mob.rarityIndex, x: Math.round(mob.x), y: Math.round(mob.y),
      hp: Math.round(mob.hp), maxHp: Math.round(mob.maxHp), biome: B.getBiomeAt(mob.x, mob.y)
    }));
    io.emit('bosses', bossList);
  }
  leaderboardAccumulator += DT;
  if (leaderboardAccumulator >= 2) {
    leaderboardAccumulator = 0;
    emitLeaderboard();
  }
  combatEvents.length = 0;
}

function serializeSelf(player) {
  return {
    id: player.id,
    name: player.name,
    color: player.color,
    x: Math.round(player.x * 10) / 10,
    y: Math.round(player.y * 10) / 10,
    vx: Math.round(player.vx),
    vy: Math.round(player.vy),
    angle: Math.round(player.angle * 100) / 100,
    aimAngle: Math.round((player.aimAngle || 0) * 100) / 100,
    hp: Math.round(player.hp * 10) / 10,
    maxHp: Math.round(player.maxHp * 10) / 10,
    shield: Math.round(player.shield * 10) / 10,
    level: player.level,
    xp: player.xp,
    xpNext: player.xpNext,
    totalXp: player.totalXp,
    alive: player.alive,
    respawnIn: player.alive ? 0 : Math.max(0, player.respawnAt - worldTime),
    attack: player.attack,
    defense: player.defense,
    biome: B.getBiomeAt(player.x, player.y),
    squadId: player.squadId,
    selected: player.selected,
    petals: player.petalViews,
    mods: {
      speedPenalty: player.mods.moveSpeedPenalty || 0,
      armor: Math.round((player.mods.armorPercent || 0) * 100),
      regen: Math.round((player.mods.regen || 0) * 10) / 10,
      pickup: Math.round((player.mods.pickupMultiplier || 1) * 100) / 100,
      fov: Math.round((player.mods.fovMultiplier || 1) * 100) / 100,
      luck: Math.round((player.mods.luck || 0) * 100),
      attraction: Math.round((player.mods.attractionBonus || 0) * 100),
      shieldMax: Math.round(player.mods.shieldMax || 0)
    },
    spongeStored: Math.round(player.spongeStored * 10) / 10,
    craftLuck: Math.round(player.craftLuck * 1000) / 1000
  };
}

function serializePlayer(player) {
  return {
    id: player.id,
    name: player.name,
    color: player.color,
    x: Math.round(player.x * 10) / 10,
    y: Math.round(player.y * 10) / 10,
    angle: Math.round(player.angle * 100) / 100,
    hp: Math.round(player.hp * 10) / 10,
    maxHp: Math.round(player.maxHp * 10) / 10,
    shield: Math.round(player.shield * 10) / 10,
    level: player.level,
    alive: player.alive,
    attack: player.attack,
    defense: player.defense,
    squadId: player.squadId,
    isBot: !!player.isBot,
    petals: player.petalViews
  };
}

function serializeMob(mob) {
  return {
    id: mob.id,
    defId: mob.defId,
    rarity: mob.rarityIndex,
    x: Math.round(mob.x * 10) / 10,
    y: Math.round(mob.y * 10) / 10,
    vx: Math.round(mob.vx || 0),
    vy: Math.round(mob.vy || 0),
    angle: Math.round((mob.angle || 0) * 100) / 100,
    radius: Math.round(mob.radius * 10) / 10,
    hp: Math.round(mob.hp * 10) / 10,
    maxHp: Math.round(mob.maxHp * 10) / 10,
    state: mob.state,
    boss: mob.boss,
    closed: !!mob.closed,
    expanded: mob.expandedUntil > worldTime,
    segments: mob.segments ? mob.segments.map(seg => ({
      x: Math.round(seg.x * 10) / 10,
      y: Math.round(seg.y * 10) / 10,
      hp: Math.round(seg.hp * 10) / 10,
      maxHp: Math.round(seg.maxHp * 10) / 10,
      angle: Math.round(seg.angle * 100) / 100
    })) : null
  };
}

function serializeProjectile(projectile) {
  return {
    id: projectile.id,
    ownerType: projectile.ownerType,
    petalId: projectile.petalId,
    x: Math.round(projectile.x * 10) / 10,
    y: Math.round(projectile.y * 10) / 10,
    vx: Math.round(projectile.vx),
    vy: Math.round(projectile.vy),
    radius: Math.round(projectile.radius * 10) / 10,
    color: projectile.color,
    life: Math.round(projectile.life * 100) / 100
  };
}

function serializePickup(pickup) {
  return {
    id: pickup.id,
    type: pickup.type,
    x: Math.round(pickup.x * 10) / 10,
    y: Math.round(pickup.y * 10) / 10,
    value: pickup.value,
    petalId: pickup.petalId,
    rarity: pickup.rarityIndex,
    ttl: Math.round(pickup.ttl)
  };
}

function serializeSummon(summon) {
  return {
    id: summon.id,
    kind: summon.kind,
    x: Math.round(summon.x * 10) / 10,
    y: Math.round(summon.y * 10) / 10,
    hp: Math.round(summon.hp),
    maxHp: Math.round(summon.maxHp),
    ownerId: summon.ownerId,
    angle: Math.round((summon.angle || 0) * 100) / 100
  };
}

function serializeEffect(effect) {
  return {
    id: effect.id,
    type: effect.type,
    x: Math.round(effect.x * 10) / 10,
    y: Math.round(effect.y * 10) / 10,
    radius: Math.round(effect.radius * 10) / 10,
    maxRadius: Math.round(effect.maxRadius * 10) / 10,
    life: Math.round(effect.life * 100) / 100,
    maxLife: effect.maxLife,
    color: effect.color,
    ownerType: effect.ownerType,
    data: effect.type === 'beam' ? effect.data : undefined
  };
}

function emitSnapshots() {
  const playersArray = [...players.values()];
  for (const player of playersArray) {
    const socket = io.sockets.sockets.get(player.socketId);
    if (!socket) continue;
    const fov = Math.max(1, player.mods.fovMultiplier || 1);
    const halfW = Math.min(B.VIEW.MAX_HALF_WIDTH, (player.viewW / 2) * fov) + B.VIEW.BUFFER;
    const halfH = Math.min(B.VIEW.MAX_HALF_HEIGHT, (player.viewH / 2) * fov) + B.VIEW.BUFFER;
    const visible = dynamicGrid.queryRect(player.x - halfW, player.y - halfH, halfW * 2, halfH * 2);
    const bucket = { players: [], mobs: [], projectiles: [], pickups: [], summons: [], effects: [] };
    for (const entity of visible) {
      switch (entity._netType) {
        case 'player': if (entity.id !== player.id && entity.alive) bucket.players.push(serializePlayer(entity)); break;
        case 'mob': if (!entity.dead) bucket.mobs.push(serializeMob(entity)); break;
        case 'projectile': bucket.projectiles.push(serializeProjectile(entity)); break;
        case 'pickup': if (canSeePickup(player, entity)) bucket.pickups.push(serializePickup(entity)); break;
        case 'summon': bucket.summons.push(serializeSummon(entity)); break;
        case 'effect': bucket.effects.push(serializeEffect(entity)); break;
        default: break;
      }
    }
    const events = combatEvents.filter(event => Math.abs(event.x - player.x) <= halfW && Math.abs(event.y - player.y) <= halfH).slice(-45);
    const squadmates = [];
    if (player.squadId) {
      const squad = squads.get(player.squadId);
      if (squad) for (const id of squad.members) {
        if (id === player.id) continue;
        const mate = players.get(id);
        if (mate) squadmates.push({ id: mate.id, name: mate.name, x: Math.round(mate.x), y: Math.round(mate.y), hp: Math.round(mate.hp), maxHp: Math.round(mate.maxHp), level: mate.level, alive: mate.alive });
      }
    }
    const playerBiome = B.getBiomeAt(player.x, player.y);
    const nearbySquads = [];
    for (const squad of squads.values()) {
      if (squad.id === player.squadId || squad.members.size >= 4) continue;
      let near = false;
      const memberNames = [];
      for (const memberId of squad.members) {
        const member = players.get(memberId);
        if (!member) continue;
        memberNames.push(member.name);
        if (B.distanceSq(member.x, member.y, player.x, player.y) < 8000 * 8000) near = true;
        if (member.isBot && member.homeBiome === playerBiome) near = true;
      }
      if (near) nearbySquads.push({ id: squad.id, code: squad.code, biome: squad.biome || playerBiome, members: memberNames.slice(0, 4), size: squad.members.size });
      if (nearbySquads.length >= 8) break;
    }
    const nearbyBots = [];
    for (const candidate of players.values()) {
      if (!candidate.isBot || !candidate.alive) continue;
      const d = B.distance(candidate.x, candidate.y, player.x, player.y);
      if (d < 3500) nearbyBots.push({
        id: candidate.id, name: candidate.name, level: candidate.level,
        biome: candidate.homeBiome, distance: Math.round(d),
        inSquad: !!candidate.squadId, squadId: candidate.squadId
      });
      if (nearbyBots.length >= 8) break;
    }
    socket.emit('snapshot', {
      t: Math.round(worldTime * 1000),
      self: serializeSelf(player),
      squadmates,
      portals: B.PORTALS,
      nearbySquads,
      nearbyBots,
      ...bucket,
      events
    });
  }
}

function emitLeaderboard() {
  const list = [...players.values()].filter(p => !p.isBot)
    .sort((a, b) => b.totalXp - a.totalXp)
    .slice(0, 10)
    .map((p, index) => ({ rank: index + 1, id: p.id, name: p.name, level: p.level, xp: p.totalXp, color: p.color, bossKills: p.bossKills }));
  io.emit('leaderboard', list);
}

// ---------------------------------------------------------------------------
// Chat, squads and announcements
// ---------------------------------------------------------------------------

function announce(text, color) {
  io.emit('chat', { channel: 'system', system: true, from: 'WORLD', text, color: color || '#ffe65d', time: Date.now() });
  io.emit('announcement', { text, color: color || '#ffe65d' });
}

function squadPayload(squad) {
  return {
    id: squad.id,
    code: squad.code,
    leader: squad.leader,
    members: [...squad.members].map(id => {
      const p = players.get(id);
      return p ? { id, name: p.name, level: p.level, color: p.color, leader: id === squad.leader } : null;
    }).filter(Boolean)
  };
}

function sendSquadUpdate(squad) {
  if (!squad) return;
  const payload = squadPayload(squad);
  for (const id of squad.members) {
    const p = players.get(id);
    if (!p) continue;
    const socket = io.sockets.sockets.get(p.socketId);
    if (socket) socket.emit('squadUpdate', payload);
  }
}

function leaveSquad(player) {
  if (!player.squadId) return;
  const squad = squads.get(player.squadId);
  player.squadId = null;
  if (squad) {
    squad.members.delete(player.id);
    if (squad.members.size === 0) squads.delete(squad.id);
    else {
      if (squad.leader === player.id) squad.leader = [...squad.members][0];
      sendSquadUpdate(squad);
    }
  }
  const socket = io.sockets.sockets.get(player.socketId);
  if (socket) socket.emit('squadUpdate', null);
}

function createSquad(player) {
  leaveSquad(player);
  let code;
  do { code = (nextSquadCode++).toString(36).toUpperCase().padStart(4, '0'); } while ([...squads.values()].some(s => s.code === code));
  const squad = { id: nextId('q'), code, leader: player.id, members: new Set([player.id]), created: worldTime };
  squads.set(squad.id, squad);
  player.squadId = squad.id;
  sendSquadUpdate(squad);
}

function joinSquad(player, code) {
  const squad = [...squads.values()].find(s => s.code === String(code || '').toUpperCase().trim());
  if (!squad || squad.members.size >= 4) return false;
  leaveSquad(player);
  squad.members.add(player.id);
  player.squadId = squad.id;
  sendSquadUpdate(squad);
  return true;
}

// ---------------------------------------------------------------------------
// Crafting and hotbar operations
// ---------------------------------------------------------------------------

function equipPetal(player, uid, slot) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= B.PLAYER.INVENTORY_ACTIVE) return false;
  if (slot >= B.getUnlockedSlots(player.level)) return false;
  const found = findPetal(player, uid);
  if (!found) return false;
  if (found.row === 'active' && found.index === slot) return true;
  const displaced = player.active[slot];
  if (found.row === 'active') {
    player.active[slot] = found.petal;
    player.active[found.index] = displaced;
  } else {
    player.active[slot] = found.petal;
    player.reserve[found.index] = displaced;
  }
  player.selected = slot;
  recalcPlayer(player);
  sendInventory(player);
  return true;
}

function unequipPetal(player, slot) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= B.PLAYER.INVENTORY_ACTIVE) return false;
  const petal = player.active[slot];
  if (!petal) return false;
  const emptyIndex = player.reserve.findIndex(item => !item);
  if (emptyIndex < 0) return false;
  player.active[slot] = null;
  player.reserve[emptyIndex] = petal;
  recalcPlayer(player);
  sendInventory(player);
  return true;
}

function swapPetalSlot(player, slot) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= 10) return;
  if (slot >= B.getUnlockedSlots(player.level)) return;
  const a = player.active[slot];
  player.active[slot] = player.reserve[slot];
  player.reserve[slot] = a;
  player.selected = slot;
  recalcPlayer(player);
  sendInventory(player);
}

function collectPetalLocations(player, petalId, rarityIndex) {
  const locations = [];
  player.active.forEach((petal, index) => {
    if (petal && petal.petalId === petalId && petal.rarityIndex === rarityIndex) locations.push({ row: 'active', index, petal });
  });
  player.reserve.forEach((petal, index) => {
    if (petal && petal.petalId === petalId && petal.rarityIndex === rarityIndex) locations.push({ row: 'reserve', index, petal });
  });
  return locations;
}

function attemptCraft(player, petalId, rarityIndex) {
  if (rarityIndex >= 7) return null;
  const locations = collectPetalLocations(player, petalId, rarityIndex);
  if (locations.length < B.CRAFTING.INPUT_COUNT) return null;
  const rarity = B.getRarity(rarityIndex);
  const chance = Math.min(0.95, rarity.craftChance + player.craftLuck);
  const success = Math.random() < chance;
  if (success) {
    for (const item of locations.slice(0, B.CRAFTING.INPUT_COUNT)) removePetalAt(player, item.row, item.index);
    const nextRarity = rarityIndex + 1;
    addPetalToInventory(player, petalId, nextRarity);
    player.craftLuck = 0;
    return { success: true, chance, destroyed: 0, petalId, rarity: nextRarity, fromRarity: rarityIndex, luck: player.craftLuck };
  }
  const destroyed = 1 + Math.floor(Math.random() * 4);
  const shuffled = locations.slice(0, B.CRAFTING.INPUT_COUNT).sort(() => Math.random() - 0.5);
  for (let i = 0; i < destroyed; i++) removePetalAt(player, shuffled[i].row, shuffled[i].index);
  player.craftLuck = Math.min(B.CRAFTING.MAX_LUCK, player.craftLuck + B.CRAFTING.LUCK_PER_FAILURE * destroyed);
  return { success: false, chance, destroyed, petalId, rarity: rarityIndex, fromRarity: rarityIndex, luck: player.craftLuck };
}

function announceCraftSuccess(player, petalId, rarityIndex) {
  if (rarityIndex < 6) return;
  const nextName = B.getRarity(rarityIndex).name;
  const article = /^[AEIOU]/i.test(nextName) ? 'an' : 'a';
  announce(`${player.name} crafted ${article} ${nextName} ${B.PETAL_BY_ID[petalId].name}!`, B.getRarity(rarityIndex).color);
}

function craftPetals(player, uids) {
  if (!Array.isArray(uids) || uids.length !== B.CRAFTING.INPUT_COUNT) return;
  const unique = [...new Set(uids)];
  if (unique.length !== B.CRAFTING.INPUT_COUNT) return;
  const found = unique.map(uid => findPetal(player, uid));
  if (found.some(item => !item)) return;
  const first = found[0].petal;
  if (found.some(item => item.petal.petalId !== first.petalId || item.petal.rarityIndex !== first.rarityIndex)) return;
  const result = attemptCraft(player, first.petalId, first.rarityIndex);
  if (!result) return;
  const socket = io.sockets.sockets.get(player.socketId);
  if (socket) socket.emit('craftResult', result);
  if (result.success) announceCraftSuccess(player, result.petalId, result.rarity);
  recalcPlayer(player);
  sendInventory(player);
}

function craftBulk(player) {
  const MAX_ATTEMPTS = 250;
  let attempts = 0;
  let successes = 0;
  let destroyedTotal = 0;
  const gained = [];
  while (attempts < MAX_ATTEMPTS) {
    const groups = new Map();
    for (const petal of allPetals(player)) {
      if (petal.rarityIndex >= 7) continue;
      const key = petal.petalId + '|' + petal.rarityIndex;
      groups.set(key, (groups.get(key) || 0) + 1);
    }
    let best = null;
    for (const [key, count] of groups) {
      if (count < B.CRAFTING.INPUT_COUNT) continue;
      const splitAt = key.lastIndexOf('|');
      const candidate = { petalId: key.slice(0, splitAt), rarityIndex: Number(key.slice(splitAt + 1)), count };
      if (!best || candidate.rarityIndex > best.rarityIndex ||
        (candidate.rarityIndex === best.rarityIndex && candidate.count > best.count)) best = candidate;
    }
    if (!best) break;
    const result = attemptCraft(player, best.petalId, best.rarityIndex);
    if (!result) break;
    attempts++;
    destroyedTotal += result.destroyed || 0;
    if (result.success) {
      successes++;
      gained.push(result);
    }
  }
  const socket = io.sockets.sockets.get(player.socketId);
  if (socket) {
    socket.emit('craftResult', {
      bulk: true, attempts, successes, destroyed: destroyedTotal,
      luck: player.craftLuck, gained: gained.slice(-12).map(item => ({ petalId: item.petalId, rarity: item.rarity }))
    });
  }
  for (const item of gained) announceCraftSuccess(player, item.petalId, item.rarity);
  recalcPlayer(player);
  sendInventory(player);
}

// ---------------------------------------------------------------------------
// Sockets
// ---------------------------------------------------------------------------

function sanitizeName(value) {
  return String(value || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16);
}

function sanitizeColor(value) {
  const text = String(value || '');
  return /^#[0-9a-fA-F]{6}$/.test(text) ? text.toLowerCase() : '#f4a6c1';
}

function startPlayerSession(socket, name, color, saveData, accountName) {
  if (socket.data.joined) return null;
  const player = createPlayer(socket, name, color, saveData);
  player.accountName = accountName || null;
  if (accountName) {
    const acct = accounts.byName[accountName];
    if (acct) acct.onlineSocketId = socket.id;
  }
  socket.data.playerId = player.id;
  socket.data.joined = true;
  socket.emit('welcome', {
    id: player.id,
    name: player.name,
    color: player.color,
    account: accountName ? player.name : null,
    world: { size: B.WORLD.SIZE, seed: B.STATIC_WORLD_SEED, spawnX: B.WORLD.SPAWN_X, spawnY: B.WORLD.SPAWN_Y },
    tickRate: B.WORLD.TICK_RATE,
    slots: B.getUnlockedSlots(player.level)
  });
  sendInventory(player);
  socket.emit('squadUpdate', null);
  for (let i = 0; i < 8; i++) spawnMobsNearPlayer(player);
  const message = { channel: 'system', system: true, from: 'WORLD', text: `${player.name} joined bloom.io`, color: '#8ee8ff', time: Date.now() };
  io.emit('chat', message);
  emitLeaderboard();
  return player;
}

function authFail(socket, message) {
  socket.emit('authError', { message });
}

io.on('connection', socket => {
  socket.data.joined = false;
  socket.on('join', payload => {
    if (socket.data.joined) return;
    const name = sanitizeName(payload && payload.name) || 'Flower' + Math.floor(100 + Math.random() * 900);
    if (accounts.byName[accountKey(name)]) {
      authFail(socket, 'That name belongs to an account. Log in with it, or pick a different guest name.');
      return;
    }
    startPlayerSession(socket, name, sanitizeColor(payload && payload.color), null, null);
  });

  socket.on('signup', payload => {
    if (socket.data.joined) return;
    const name = sanitizeName(payload && payload.name);
    const password = String((payload && payload.password) || '');
    if (!name) return authFail(socket, 'Enter a username first.');
    if (password.length < 4) return authFail(socket, 'Password needs at least 4 characters.');
    const key = accountKey(name);
    if (accounts.byName[key]) return authFail(socket, 'That name is taken. Switch to LOG IN instead.');
    const salt = crypto.randomBytes(16).toString('hex');
    const acct = {
      name,
      salt,
      hash: hashPassword(password, salt),
      token: makeToken(),
      data: null,
      onlineSocketId: null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    accounts.byName[key] = acct;
    flushAccounts();
    socket.emit('authOk', { name: acct.name, token: acct.token });
    startPlayerSession(socket, name, sanitizeColor(payload && payload.color), null, key);
  });

  socket.on('login', payload => {
    if (socket.data.joined) return;
    const name = sanitizeName(payload && payload.name);
    const password = String((payload && payload.password) || '');
    const acct = name ? accounts.byName[accountKey(name)] : null;
    if (!acct) return authFail(socket, 'No account with that name. Use SIGN UP to create one.');
    const expected = Buffer.from(acct.hash, 'hex');
    const provided = Buffer.from(hashPassword(password, acct.salt), 'hex');
    if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
      return authFail(socket, 'Wrong password. Try again.');
    }
    if (acct.onlineSocketId && io.sockets.sockets.get(acct.onlineSocketId)) {
      return authFail(socket, 'That account is already logged in elsewhere.');
    }
    acct.token = makeToken();
    flushAccounts();
    socket.emit('authOk', { name: acct.name, token: acct.token });
    startPlayerSession(socket, acct.name, sanitizeColor(acct.data && acct.data.color || (payload && payload.color)), acct.data, accountKey(acct.name));
  });

  socket.on('tokenLogin', payload => {
    if (socket.data.joined) return;
    const name = sanitizeName(payload && payload.name);
    const token = String((payload && payload.token) || '');
    const acct = name ? accounts.byName[accountKey(name)] : null;
    if (!acct || !token || acct.token !== token) {
      return authFail(socket, 'Your saved login expired. Please log in again.');
    }
    if (acct.onlineSocketId && io.sockets.sockets.get(acct.onlineSocketId)) {
      return authFail(socket, 'That account is already logged in elsewhere.');
    }
    socket.emit('authOk', { name: acct.name, token: acct.token });
    startPlayerSession(socket, acct.name, sanitizeColor(acct.data && acct.data.color), acct.data, accountKey(acct.name));
  });

  socket.on('input', data => {
    const player = players.get(socket.data.playerId);
    if (!player || !data) return;
    player.input.moveX = clamp(Number(data.mx) || 0, -1, 1);
    player.input.moveY = clamp(Number(data.my) || 0, -1, 1);
    player.input.attack = !!data.attack;
    player.input.defense = !!data.defense;
    if (Number.isFinite(Number(data.aim))) player.input.aimAngle = Number(data.aim);
  });

  socket.on('viewport', data => {
    const player = players.get(socket.data.playerId);
    if (!player) return;
    player.viewW = clamp(Number(data && data.w) || 1600, 480, 3840);
    player.viewH = clamp(Number(data && data.h) || 900, 320, 2160);
  });

  socket.on('selectSlot', slot => {
    const player = players.get(socket.data.playerId);
    if (!player || !Number.isInteger(slot)) return;
    if (slot < 0 || slot >= B.getUnlockedSlots(player.level)) return;
    player.selected = slot;
    sendInventory(player);
  });

  socket.on('swapSlot', slot => {
    const player = players.get(socket.data.playerId);
    if (player) swapPetalSlot(player, Number(slot));
  });

  socket.on('equipPetal', data => {
    const player = players.get(socket.data.playerId);
    if (player && data) equipPetal(player, data.uid, Number(data.slot));
  });

  socket.on('unequipPetal', slot => {
    const player = players.get(socket.data.playerId);
    if (player) unequipPetal(player, Number(slot));
  });

  socket.on('squadInviteBot', botId => {
    const player = players.get(socket.data.playerId);
    if (!player) return;
    const bot = players.get(botId);
    if (!bot || !bot.isBot || !bot.alive) return;
    if (!player.squadId) {
      socket.emit('toast', { text: 'Create a squad first, then invite a bot.', color: '#ffe65d' });
      return;
    }
    const squad = squads.get(player.squadId);
    if (!squad || squad.members.size >= 4) { socket.emit('toast', { text: 'Your squad is full.', color: '#ff8585' }); return; }
    if (B.distance(player.x, player.y, bot.x, bot.y) > 4500) {
      socket.emit('toast', { text: bot.name + ' is too far away. Meet them in their biome.', color: '#ff8585' });
      return;
    }
    leaveSquad(bot);
    squad.members.add(bot.id);
    bot.squadId = squad.id;
    bot.recruitCooldownUntil = worldTime + 60;
    sendSquadUpdate(squad);
    if (B.distance(player.x, player.y, bot.x, bot.y) > 1800) botTravelTo(bot, player.x, player.y);
    io.emit('chat', {
      channel: 'system', system: true, from: 'WORLD',
      text: bot.name + ' accepted ' + player.name + "'s squad invite!", color: '#72c8ff', time: Date.now()
    });
  });

  socket.on('craft', data => {
    const player = players.get(socket.data.playerId);
    if (player) craftPetals(player, data && data.uids);
  });

  socket.on('craftBulk', () => {
    const player = players.get(socket.data.playerId);
    if (player) craftBulk(player);
  });

  socket.on('chat', data => {
    const player = players.get(socket.data.playerId);
    if (!player) return;
    if (worldTime - player.lastChat < CHAT_RATE_SECONDS) return;
    player.lastChat = worldTime;
    const channel = data && data.channel === 'global' ? 'global' : 'local';
    const text = String(data && data.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, B.CHAT.MAX_LENGTH);
    if (!text) return;
    const message = { channel, from: player.name, color: player.color, text, time: Date.now(), system: false };
    if (channel === 'global') io.emit('chat', message);
    else {
      for (const other of players.values()) {
        if (B.distanceSq(player.x, player.y, other.x, other.y) > B.CHAT.LOCAL_RANGE * B.CHAT.LOCAL_RANGE) continue;
        const otherSocket = io.sockets.sockets.get(other.socketId);
        if (otherSocket) otherSocket.emit('chat', message);
      }
    }
  });

  socket.on('squad', data => {
    const player = players.get(socket.data.playerId);
    if (!player) return;
    const action = data && data.action;
    if (action === 'create') createSquad(player);
    else if (action === 'join') {
      if (!joinSquad(player, data.code)) socket.emit('toast', { text: 'Squad not found or full.', color: '#ff8585' });
    } else if (action === 'leave') leaveSquad(player);
  });

  socket.on('ping', sent => { socket.emit('pong', sent); });

  socket.on('disconnect', () => {
    const player = players.get(socket.data.playerId);
    if (!player) return;
    if (player.accountName) {
      savePlayerData(player);
      const acct = accounts.byName[player.accountName];
      if (acct) acct.onlineSocketId = null;
      flushAccounts();
    }
    leaveSquad(player);
    players.delete(player.id);
    const message = { channel: 'system', system: true, from: 'WORLD', text: `${player.name} left bloom.io`, color: '#aab4bd', time: Date.now() };
    io.emit('chat', message);
    emitLeaderboard();
  });
});

const CHAT_RATE_SECONDS = B.CHAT.RATE_MS / 1000;

createBots();

httpServer.listen(PORT, () => {
  console.log(`bloom.io server listening on http://localhost:${PORT}`);
  console.log(`world ${B.WORLD.SIZE}x${B.WORLD.SIZE} | ${B.PETALS.length} petals | ${B.MOBS.length} mobs | ${B.RARITIES.length} rarities`);
});

setInterval(tick, TICK_MS);
