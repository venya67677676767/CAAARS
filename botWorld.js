'use strict';

// Server-authoritative living-world NPC director for Arena Mashin 3D.
// The bots have persistent identities, positions, inventories, clan relations,
// goals and garage-war state. The language/chat layer is intentionally small
// and event-driven so it does not call an external LLM every frame.

const CLANS = [
  'Красные Волки', 'Синие Орлы', 'Зелёные Змеи',
  'Золотые Львы', 'Фиолетовые Тени', 'Ледяные Клыки'
];
const BOT_COUNT = 40;
const MAX_WORLD_ENTITIES = 50;
const WORLD_TARGET = 40;
const WORLD_BOUNDS = 760;
const BOT_NAMES = [
  'Арчи','Берк','Вега','Гром','Дизель','Енот','Жнец','Зип','Искра','Кай','Клык','Лис',
  'Молот','Норд','Оникс','Пепел','Радар','Рекс','Скат','Тайфун','Уголёк','Фокс','Хантер','Циклон',
  'Шторм','Эхо','Юкон','Ястреб','Аксель','Бриз','Вольт','Гранит','Дрейк','Жук','Зевс','Кварц',
  'Локи','Метеор','Нитро','Орбит'
];
const ARCHETYPES = ['сборщик','разведчик','защитник','штурмовик','торговец'];
const BASES = [
  { x: -520, z: -510 }, { x: 520, z: -510 },
  { x: -520, z: 510 }, { x: 520, z: 510 },
  { x: -575, z: 0 }, { x: 575, z: 0 }
];
const WAR_PAIRS = [[0, 1], [2, 3], [4, 5]];
const ALLY_PAIRS = [[0, 2], [1, 4], [3, 5]];
const RESOURCE_TYPES = ['metal', 'fuel', 'crystal'];
const CARAVAN_GOODS = [
  { id: 'drill', label: 'бур', price: 105, stock: 2 },
  { id: 'c4', label: 'заряд', price: 145, stock: 3 },
  { id: 'carArmor', label: 'броня машины', price: 85, stock: 3 },
  { id: 'garageArmor', label: 'броня гаража', price: 120, stock: 2 },
  { id: 'cargoBody', label: 'грузовой модуль', price: 95, stock: 2 }
];

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const wrapAngle = (v) => {
  while (v > Math.PI) v -= Math.PI * 2;
  while (v < -Math.PI) v += Math.PI * 2;
  return v;
};
const pairKey = (a, b) => a < b ? `${a}:${b}` : `${b}:${a}`;
const safeInt = (v, d = 0) => Number.isFinite(Number(v)) ? Math.floor(Number(v)) : d;
const safeNum = (v, d = 0) => Number.isFinite(Number(v)) ? Number(v) : d;

function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s += 0x6D2B79F5;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createBotDirector({ io, room, world, pool = null }) {
  let lastSnapshotAt = 0;
  let lastSaveAt = 0;
  let lastGlobalChatAt = 0;
  let lastDiplomacyAt = Date.now() + 90000;
  let persistenceReady = false;
  let persistenceError = null;
  const random = seeded(0xA93E2026);

  world.bots = world.bots instanceof Map ? world.bots : new Map();
  // NPCs not currently occupying a world slot stay here with all progress intact.
  world.botReserve = world.botReserve instanceof Map ? world.botReserve : new Map();
  world.botGarages = world.botGarages instanceof Map ? world.botGarages : new Map();
  // Player-built and world-seeded garages are shared for every connected client.
  world.playerGarages = world.playerGarages instanceof Map ? world.playerGarages : new Map();
  world.resources = Array.isArray(world.resources) ? world.resources : [];
  world.clanRelations = world.clanRelations || {};
  world.wars = Array.isArray(world.wars) ? world.wars : [];

  function relation(a, b) {
    if (a == null || b == null || a === b) return 100;
    return safeNum(world.clanRelations[pairKey(a, b)], 0);
  }
  function isEnemyClan(a, b) { return a != null && b != null && a !== b && relation(a, b) <= -25; }
  function isAlliedClan(a, b) { return a != null && b != null && a !== b && relation(a, b) >= 25; }

  function botChat(bot, message, force = false) {
    const now = Date.now();
    if (!force && bot && now - (bot.lastChatAt || 0) < 26000) return false;
    if (now - lastGlobalChatAt < 2600) return false;
    if (bot) bot.lastChatAt = now;
    lastGlobalChatAt = now;
    const item = {
      id: `npc-chat-${now}-${Math.floor(random() * 1e6)}`,
      playerId: null,
      senderType: 'bot',
      botId: bot ? bot.id : null,
      clan: bot ? bot.clan : null,
      teamName: bot && Number.isInteger(bot.clan) ? (CLANS[bot.clan] || 'Команда') : 'Одиночка',
      name: bot ? bot.name : 'Система мира',
      message: String(message).slice(0, 180),
      at: now
    };
    io.to(room).emit('chat:message', item);
    return true;
  }

  function emitCounts(humanCount) {
    const bots = world.bots.size;
    const total = humanCount + bots;
    io.to(room).emit('world:count', {
      playerCount: humanCount,
      botCount: bots,
      totalCount: total,
      targetTotal: WORLD_TARGET,
      maxPlayers: MAX_WORLD_ENTITIES,
      humanLimit: MAX_WORLD_ENTITIES
    });
  }

  function safeBot(bot) {
    return {
      id: bot.id, name: bot.name, bt: bot.bt, clan: bot.clan,
      x: bot.x, z: bot.z, th: bot.th, speed: bot.speed,
      hp: bot.hp, max: bot.max, state: bot.state,
      archetype: bot.archetype, kills: bot.kills,
      updatedAt: bot.updatedAt
    };
  }

  function safeGarage(g) {
    return {
      id: g.id, clan: g.clan, x: g.x, z: g.z, hp: g.hp, max: g.max,
      lvl: g.lvl, main: !!g.main, lastAttackedAt: g.lastAttackedAt || 0,
      destroyedAt: g.destroyedAt || 0
    };
  }

  function snapshot() {
    const botStates = {};
    for (const bot of world.bots.values()) botStates[bot.state] = (botStates[bot.state] || 0) + 1;
    return {
      bots: [...world.bots.values()].map(safeBot),
      botGarages: [...world.botGarages.values()].map(safeGarage),
      // Only public garage fields are broadcast; no socket/session secrets are stored here.
      playerGarages: [...world.playerGarages.values()].map((g) => ({
        id: g.id, clan: g.clan, ownerName: g.ownerName || null, owner: g.ownerName || null,
        x: g.x, z: g.z, hp: g.hp, max: g.max, lvl: g.lvl, main: !!g.main,
        R: g.R, rot: g.rot, baseY: g.baseY, st: g.st, security: g.security,
        armor: g.armor || 0, breachedUntil: g.breachedUntil || 0, looted: !!g.looted, destroyedAt: g.destroyedAt || 0, updatedAt: g.updatedAt || 0
      })),
      clanRelations: world.clanRelations,
      wars: world.wars,
      resources: world.resources.filter((r) => r.amount > 0.5).map((r) => ({ id: r.id, type: r.type, x: r.x, z: r.z })),
      botStates,
      botCount: world.bots.size,
      totalCount: world.players.size + world.bots.size,
      targetTotal: WORLD_TARGET,
      maxPlayers: MAX_WORLD_ENTITIES,
      caravan: world.caravan,
      nextCaravanAt: world.nextCaravanAt,
      environment: world.environment || null
    };
  }

  function resourceSeed() {
    if (world.resources.length) return;
    const rnd = seeded(0xC0FFEE);
    for (let i = 0; i < 165; i++) {
      const t = i % 3;
      let x = (rnd() * 2 - 1) * 700;
      let z = (rnd() * 2 - 1) * 700;
      // Keep most virtual mining spots away from the six clan headquarters.
      if (BASES.some((p) => Math.hypot(p.x - x, p.z - z) < 90)) {
        x = clamp(x + (x < 0 ? -130 : 130), -700, 700);
        z = clamp(z + (z < 0 ? -100 : 100), -700, 700);
      }
      world.resources.push({ id: `res-${i + 1}`, type: RESOURCE_TYPES[t], x, z, amount: 45 + rnd() * 55, max: 75 + rnd() * 45, respawnAt: 0 });
    }
  }

  function setRelation(a, b, value) {
    if (a == null || b == null || a === b) return;
    world.clanRelations[pairKey(a, b)] = clamp(value, -100, 100);
  }

  function seedWorld() {
    if (!world.botGarages.size) {
      BASES.forEach((base, clan) => {
        const g = {
          id: `npc-hq-${clan}`, clan, x: base.x, z: base.z,
          hp: 1800, max: 1800, lvl: 1, main: true,
          stock: { metal: 30, fuel: 18, crystal: 8 },
          lastAttackedAt: 0, lastAttackerId: null, destroyedAt: 0,
          lastRaidAnnouncement: 0, rebuildAt: 0
        };
        world.botGarages.set(g.id, g);
      });
    }

    if (!Object.keys(world.clanRelations).length) {
      WAR_PAIRS.forEach(([a, b]) => setRelation(a, b, -65));
      ALLY_PAIRS.forEach(([a, b]) => setRelation(a, b, 55));
    }
    if (!world.wars.length) {
      world.wars = WAR_PAIRS.map(([a, b]) => ({ key: pairKey(a, b), a, b, startedAt: Date.now(), endedAt: 0, reason: 'clan-conflict' }));
    }

    if (world.bots.size + world.botReserve.size < BOT_COUNT) {
      const existingIds = new Set([...world.bots.keys(), ...world.botReserve.keys()]);
      for (let i = 0; i < BOT_COUNT; i++) {
        const botId = `npc-${String(i + 1).padStart(3, '0')}`;
        if (existingIds.has(botId)) continue;
        const clan = i % CLANS.length;
        const home = primaryGarage(clan);
        const angle = random() * Math.PI * 2;
        const radius = 20 + random() * 62;
        const archetype = ARCHETYPES[i % ARCHETYPES.length];
        const bot = {
          id: botId,
          name: BOT_NAMES[i], bt: Math.floor(random() * 8), clan,
          x: clamp(home.x + Math.cos(angle) * radius, -WORLD_BOUNDS, WORLD_BOUNDS),
          z: clamp(home.z + Math.sin(angle) * radius, -WORLD_BOUNDS, WORLD_BOUNDS),
          th: random() * Math.PI * 2, speed: 7.2 + random() * 3.6,
          hp: 280 + random() * 110, max: 400,
          archetype, aggression: archetype === 'штурмовик' ? 0.72 + random() * 0.25 : 0.25 + random() * 0.55,
          greed: archetype === 'торговец' ? 0.8 + random() * 0.18 : 0.3 + random() * 0.55,
          loyalty: 0.55 + random() * 0.42,
          cargo: { metal: 0, fuel: 0, crystal: 0 },
          inventory: { items: [], coins: 80 + Math.floor(random() * 160) },
          state: 'gather', targetX: home.x, targetZ: home.z,
          targetResourceId: null, targetBotId: null, targetGarageId: null,
          homeGarageId: home.id, decisionAt: Date.now() + Math.floor(random() * 5000),
          attackAt: 0, lastChatAt: 0, updatedAt: Date.now(),
          respawnAt: 0, kills: 0, currentWar: null,
          assistPlayerId: null, buildSpot: null
        };
        world.bots.set(bot.id, bot);
        existingIds.add(bot.id);
      }
    }
    resourceSeed();
    if (!world.nextCaravanAt || world.nextCaravanAt < Date.now() - 60000) world.nextCaravanAt = Date.now() + 210000;
  }

  function primaryGarage(clan) {
    const list = [...world.botGarages.values()].filter((g) => g.clan === clan && !g.destroyedAt).sort((a, b) => Number(b.main) - Number(a.main));
    return list[0] || { id: `npc-hq-${clan}`, clan, ...BASES[clan] };
  }

  function nearestGarage(clan, x, z) {
    let best = null, bestD = Infinity;
    for (const g of world.botGarages.values()) {
      if (g.clan !== clan || g.destroyedAt) continue;
      const d = Math.hypot(g.x - x, g.z - z);
      if (d < bestD) { bestD = d; best = g; }
    }
    return best || primaryGarage(clan);
  }

  function nearestResource(bot) {
    let best = null, bestD = Infinity;
    for (const node of world.resources) {
      if (node.amount <= 0.5 && node.respawnAt > Date.now()) continue;
      const d = (node.x - bot.x) ** 2 + (node.z - bot.z) ** 2;
      const preference = node.type === 'metal' ? 1 : node.type === 'fuel' ? 1.06 : 1.15;
      const score = d * preference;
      if (score < bestD) { bestD = score; best = node; }
    }
    return best;
  }

  function nearestEnemyBot(bot, maxRange = 95) {
    let best = null, bestD = maxRange * maxRange;
    for (const other of world.bots.values()) {
      if (other.id === bot.id || other.respawnAt > Date.now() || !isEnemyClan(bot.clan, other.clan)) continue;
      const d = (other.x - bot.x) ** 2 + (other.z - bot.z) ** 2;
      if (d < bestD) { bestD = d; best = other; }
    }
    return best;
  }

  function nearestEnemyGarage(bot) {
    let best = null, bestD = Infinity;
    for (const g of world.botGarages.values()) {
      if (g.destroyedAt || !isEnemyClan(bot.clan, g.clan)) continue;
      const d = (g.x - bot.x) ** 2 + (g.z - bot.z) ** 2;
      if (d < bestD) { bestD = d; best = g; }
    }
    return best;
  }

  function startWar(a, b, reasonBot = null) {
    if (a == null || b == null || a === b) return;
    const old = relation(a, b);
    setRelation(a, b, Math.min(old, -60));
    const key = pairKey(a, b);
    if (!world.wars.some((w) => w.key === key && !w.endedAt)) {
      world.wars.push({ key, a: Math.min(a, b), b: Math.max(a, b), startedAt: Date.now(), endedAt: 0, reason: 'raid' });
      const speaker = reasonBot || [...world.bots.values()].find((q) => q.clan === a);
      if (speaker) botChat(speaker, `Началась война с кланом «${CLANS[b]}»! Готовьте гаражи и собирайте отряд.`);
    }
  }

  function setTask(bot, state, x, z, extra = {}) {
    bot.state = state;
    bot.targetX = clamp(safeNum(x, bot.x), -WORLD_BOUNDS, WORLD_BOUNDS);
    bot.targetZ = clamp(safeNum(z, bot.z), -WORLD_BOUNDS, WORLD_BOUNDS);
    bot.decisionAt = Date.now() + 2500 + Math.floor(random() * 3500);
    Object.assign(bot, extra);
  }

  function chooseBuildSpot(bot, home) {
    for (let i = 0; i < 16; i++) {
      const angle = random() * Math.PI * 2;
      const radius = 75 + random() * 100;
      const x = clamp(home.x + Math.cos(angle) * radius, -WORLD_BOUNDS, WORLD_BOUNDS);
      const z = clamp(home.z + Math.sin(angle) * radius, -WORLD_BOUNDS, WORLD_BOUNDS);
      const close = [...world.botGarages.values()].some((g) => !g.destroyedAt && Math.hypot(g.x - x, g.z - z) < 70);
      if (!close) return { x, z };
    }
    return null;
  }

  function chooseTask(bot, now) {
    if (bot.state === 'raid' && world.botGarages.has(bot.targetGarageId) && !world.botGarages.get(bot.targetGarageId).destroyedAt) return;
    if (bot.state === 'fight' && world.bots.has(bot.targetBotId) && world.bots.get(bot.targetBotId).respawnAt <= now) return;
    if (bot.state === 'fightPlayer' && world.players.has(bot.targetPlayerId)) return;
    if (bot.state === 'caravan' && world.caravan && world.caravan.expiresAt > now) return;
    if (bot.state === 'build' && bot.buildSpot) return;
    if (bot.state === 'assist' && bot.assistPlayerId && world.players.has(bot.assistPlayerId)) return;
    const home = nearestGarage(bot.clan, bot.x, bot.z);
    const underAttack = [...world.botGarages.values()].find((g) => g.clan === bot.clan && !g.destroyedAt && now - (g.lastAttackedAt || 0) < 38000);
    if (bot.hp < bot.max * 0.28 && home) {
      return setTask(bot, 'retreat', home.x, home.z, { targetGarageId: home.id, targetBotId: null });
    }
    if (underAttack) {
      const attacker = world.bots.get(underAttack.lastAttackerId);
      if (attacker && attacker.respawnAt <= now) return setTask(bot, 'defend', attacker.x, attacker.z, { targetGarageId: underAttack.id, targetBotId: attacker.id });
      return setTask(bot, 'defend', underAttack.x, underAttack.z, { targetGarageId: underAttack.id, targetBotId: null });
    }
    const enemy = nearestEnemyBot(bot, 78);
    if (enemy && bot.aggression > 0.38) return setTask(bot, 'fight', enemy.x, enemy.z, { targetBotId: enemy.id, targetGarageId: null });
    const enemyPlayer = [...world.players.values()].find((p) => {
      if (p.clan == null) return bot.aggression > 0.88 && Math.hypot(p.x - bot.x, p.z - bot.z) < 58;
      return isEnemyClan(bot.clan, p.clan) && Math.hypot(p.x - bot.x, p.z - bot.z) < 72;
    });
    if (enemyPlayer && bot.aggression > 0.62) return setTask(bot, 'fightPlayer', enemyPlayer.x, enemyPlayer.z, { targetPlayerId: enemyPlayer.id, targetBotId: null, targetGarageId: null });
    if (world.caravan && bot.greed > 0.42 && world.caravan.expiresAt > now && Object.values(world.caravan.stock || {}).some((v) => v > 0)) {
      return setTask(bot, 'caravan', world.caravan.x, world.caravan.z, { targetBotId: null, targetGarageId: null });
    }
    const cargoTotal = bot.cargo.metal + bot.cargo.fuel + bot.cargo.crystal;
    if (cargoTotal >= 58) return setTask(bot, 'deposit', home.x, home.z, { targetGarageId: home.id, targetResourceId: null });

    if (bot.aggression > 0.66 && now > bot.decisionAt && random() < 0.34) {
      const enemyGarage = nearestEnemyGarage(bot);
      if (enemyGarage) {
        startWar(bot.clan, enemyGarage.clan, bot);
        return setTask(bot, 'raid', enemyGarage.x, enemyGarage.z, { targetGarageId: enemyGarage.id, targetBotId: null, raidAt: 0 });
      }
    }

    const clanGarages = [...world.botGarages.values()].filter((g) => g.clan === bot.clan && !g.destroyedAt);
    if (clanGarages.length < 3 && home.stock.metal >= 105 && home.stock.fuel >= 55 && random() < 0.16) {
      const spot = chooseBuildSpot(bot, home);
      if (spot) return setTask(bot, 'build', spot.x, spot.z, { buildSpot: spot, targetGarageId: home.id });
    }
    const node = nearestResource(bot);
    if (node) return setTask(bot, 'gather', node.x, node.z, { targetResourceId: node.id, targetGarageId: null, targetBotId: null });
    return setTask(bot, 'deposit', home.x, home.z, { targetGarageId: home.id });
  }

  function moveBot(bot, tx, tz, dt, speedScale = 1) {
    const dx = tx - bot.x, dz = tz - bot.z;
    const d = Math.hypot(dx, dz);
    if (d < 0.8) return d;
    const desired = Math.atan2(dx, dz);
    const turn = clamp(wrapAngle(desired - bot.th), -2.1 * dt, 2.1 * dt);
    bot.th = wrapAngle(bot.th + turn);
    const aligned = Math.max(0.25, Math.cos(wrapAngle(desired - bot.th)));
    const step = Math.min(d, bot.speed * speedScale * aligned * dt);
    bot.x = clamp(bot.x + Math.sin(bot.th) * step, -WORLD_BOUNDS, WORLD_BOUNDS);
    bot.z = clamp(bot.z + Math.cos(bot.th) * step, -WORLD_BOUNDS, WORLD_BOUNDS);
    bot.updatedAt = Date.now();
    return d;
  }

  function botDeath(bot, killer) {
    bot.hp = 0;
    bot.respawnAt = Date.now() + 18000 + Math.floor(random() * 12000);
    bot.state = 'destroyed';
    bot.targetBotId = null;
    bot.targetGarageId = null;
    if (killer) {
      killer.kills = (killer.kills || 0) + 1;
      killer.cargo.metal += Math.min(8, bot.cargo.metal || 0);
      killer.cargo.fuel += Math.min(5, bot.cargo.fuel || 0);
    }
    if (killer && random() < 0.45) botChat(killer, `Минус один противник. Возвращаюсь к заданию.`);
  }

  function chooseCaravanPurchase(bot, now) {
    const caravan = world.caravan;
    if (!caravan || caravan.expiresAt <= now) return false;
    const goods = CARAVAN_GOODS.filter((g) => (caravan.stock && caravan.stock[g.id] > 0) && bot.inventory.coins >= g.price);
    if (!goods.length) return false;
    goods.sort((a, b) => (b.price / Math.max(1, caravan.stock[b.id])) - (a.price / Math.max(1, caravan.stock[a.id])));
    const chosen = goods[0];
    caravan.stock[chosen.id]--;
    bot.inventory.coins -= chosen.price;
    bot.inventory.items.push(chosen.id);
    bot.state = 'gather';
    bot.targetBotId = null;
    bot.decisionAt = now + 9000;
    if (botChat(bot, `Успел купить ${chosen.label} у каравана. Еду обратно к своим.`)) return true;
    return true;
  }

  function createSatelliteGarage(bot) {
    const spot = bot.buildSpot;
    const home = primaryGarage(bot.clan);
    if (!spot || !home || home.stock.metal < 105 || home.stock.fuel < 55) return false;
    const count = [...world.botGarages.values()].filter((g) => g.clan === bot.clan && !g.destroyedAt).length;
    if (count >= 3) return false;
    home.stock.metal -= 105; home.stock.fuel -= 55;
    const id = `npc-g-${bot.clan}-${Date.now()}-${Math.floor(random() * 9999)}`;
    world.botGarages.set(id, {
      id, clan: bot.clan, x: spot.x, z: spot.z, hp: 780, max: 780, lvl: 1, main: false,
      stock: { metal: 0, fuel: 0, crystal: 0 }, lastAttackedAt: 0,
      lastAttackerId: null, destroyedAt: 0, lastRaidAnnouncement: 0, rebuildAt: 0
    });
    bot.buildSpot = null;
    bot.state = 'gather';
    botChat(bot, `Построили новый гараж клана «${CLANS[bot.clan]}». Теперь у нас ещё одна точка снабжения.`);
    return true;
  }

  function tickBot(bot, dt, now) {
    if (bot.respawnAt && bot.respawnAt > now) return;
    if (bot.respawnAt && bot.respawnAt <= now) {
      const home = primaryGarage(bot.clan);
      bot.x = home.x + (random() - 0.5) * 28;
      bot.z = home.z + (random() - 0.5) * 28;
      bot.hp = bot.max; bot.respawnAt = 0; bot.state = 'gather';
      botChat(bot, 'Вернулся в строй. Проверяю, что происходит.');
    }

    if (now >= (bot.decisionAt || 0)) chooseTask(bot, now);

    if (bot.state === 'gather') {
      let node = world.resources.find((q) => q.id === bot.targetResourceId && (q.amount > 0.5 || q.respawnAt <= now));
      if (!node) {
        node = nearestResource(bot);
        if (node) { bot.targetResourceId = node.id; bot.targetX = node.x; bot.targetZ = node.z; }
      }
      if (!node) return;
      const d = moveBot(bot, node.x, node.z, dt, 1);
      if (d < 9) {
        if (node.amount <= 0.5 && node.respawnAt <= now) node.amount = node.max;
        const cargo = bot.cargo;
        const total = cargo.metal + cargo.fuel + cargo.crystal;
        const amount = Math.min(node.amount, 4.0 * dt, Math.max(0, 78 - total));
        if (amount > 0) { cargo[node.type] += amount; node.amount -= amount; }
        if (node.amount <= 0.5) node.respawnAt = now + 60000;
        if (total + amount >= 58) setTask(bot, 'deposit', primaryGarage(bot.clan).x, primaryGarage(bot.clan).z, { targetGarageId: primaryGarage(bot.clan).id });
      }
      return;
    }

    if (bot.state === 'deposit' || bot.state === 'retreat') {
      const home = nearestGarage(bot.clan, bot.x, bot.z);
      const d = moveBot(bot, home.x, home.z, dt, bot.state === 'retreat' ? 1.3 : 1);
      if (d < 18) {
        const total = bot.cargo.metal + bot.cargo.fuel + bot.cargo.crystal;
        home.stock.metal += bot.cargo.metal; home.stock.fuel += bot.cargo.fuel; home.stock.crystal += bot.cargo.crystal;
        bot.cargo = { metal: 0, fuel: 0, crystal: 0 };
        if (bot.state === 'retreat') bot.hp = Math.min(bot.max, bot.hp + 15 * dt + 110);
        if (bot.hp < bot.max * 0.78) bot.hp = Math.min(bot.max, bot.hp + 80);
        bot.state = 'gather'; bot.decisionAt = now + 2200;
        if (total >= 35 && random() < 0.13) botChat(bot, 'Ресурсы доставлены на базу.');
      }
      return;
    }

    if (bot.state === 'caravan') {
      const c = world.caravan;
      if (!c || c.expiresAt <= now) { bot.state = 'gather'; bot.decisionAt = now + 500; return; }
      const d = moveBot(bot, c.x, c.z, dt, 1.12);
      if (d < 22) chooseCaravanPurchase(bot, now);
      return;
    }

    if (bot.state === 'build') {
      const spot = bot.buildSpot;
      if (!spot) { bot.state = 'gather'; return; }
      const d = moveBot(bot, spot.x, spot.z, dt, 0.9);
      if (d < 15) createSatelliteGarage(bot);
      return;
    }

    if (bot.state === 'raid') {
      const g = world.botGarages.get(bot.targetGarageId);
      if (!g || g.destroyedAt) { bot.state = 'gather'; bot.targetGarageId = null; bot.decisionAt = now + 1000; return; }
      const d = moveBot(bot, g.x, g.z, dt, 1.08);
      if (d < 18 && now >= (bot.raidAt || 0)) {
        bot.raidAt = now + 2600;
        const damage = 17 + bot.aggression * 16;
        g.hp = Math.max(0, g.hp - damage); g.lastAttackedAt = now; g.lastAttackerId = bot.id;
        if (!g.lastRaidAnnouncement || now - g.lastRaidAnnouncement > 24000) {
          g.lastRaidAnnouncement = now;
          botChat(bot, `Атакуем гараж клана «${CLANS[g.clan]}»! Нужна поддержка нашего отряда.`);
        }
        if (g.hp <= 0) {
          g.destroyedAt = now; g.rebuildAt = now + 70000;
          bot.cargo.metal += 10;
          bot.state = 'gather'; bot.targetGarageId = null; bot.decisionAt = now + 5000;
          botChat(bot, `Гараж противника разрушен! Забираем добычу и отходим.`);
        }
      }
      return;
    }

    if (bot.state === 'defend' || bot.state === 'assist') {
      let target = bot.state === 'assist' ? null : world.bots.get(bot.targetBotId);
      const garage = world.botGarages.get(bot.targetGarageId);
      if (bot.state === 'assist') {
        const player = world.players.get(bot.assistPlayerId);
        if (!player) { bot.state = 'gather'; bot.assistPlayerId = null; return; }
        bot.targetX = player.x; bot.targetZ = player.z;
        target = nearestEnemyBot(bot, 55);
        if (!target) {
          const d = moveBot(bot, player.x, player.z, dt, 1.08);
          if (d < 18) { bot.state = 'gather'; bot.assistPlayerId = null; bot.decisionAt = now + 5000; }
          return;
        }
      }
      if (target && target.respawnAt <= now) {
        const d = moveBot(bot, target.x, target.z, dt, 1.12);
        if (d < 12 && now >= (bot.attackAt || 0)) {
          bot.attackAt = now + 1350;
          target.hp -= 12 + bot.aggression * 6;
          if (target.hp <= 0) botDeath(target, bot);
        }
        return;
      }
      if (garage && !garage.destroyedAt) {
        const d = moveBot(bot, garage.x, garage.z, dt, 1.04);
        if (d < 20) {
          const enemy = nearestEnemyBot(bot, 32);
          if (enemy) { bot.targetBotId = enemy.id; bot.state = 'defend'; }
          else { bot.state = 'gather'; bot.decisionAt = now + 4000; }
        }
        return;
      }
      bot.state = 'gather'; bot.decisionAt = now + 500;
      return;
    }

    if (bot.state === 'fightPlayer') {
      const target = world.players.get(bot.targetPlayerId);
      if (!target || (target.clan != null && !isEnemyClan(bot.clan, target.clan))) {
        bot.state = 'gather'; bot.targetPlayerId = null; bot.decisionAt = now + 1200; return;
      }
      const d = moveBot(bot, target.x, target.z, dt, 1.04);
      if (d < 13 && now >= (bot.attackAt || 0)) {
        bot.attackAt = now + 1650;
        const damage = 7 + bot.aggression * 6;
        target.hp = Math.max(0, target.hp - damage);
        io.to(target.id).emit('npc:hit', { botId: bot.id, botName: bot.name, damage, x: bot.x, z: bot.z, at: now });
      }
      return;
    }

    if (bot.state === 'fight') {
      const target = world.bots.get(bot.targetBotId);
      if (!target || target.respawnAt > now || !isEnemyClan(bot.clan, target.clan)) {
        bot.state = 'gather'; bot.targetBotId = null; bot.decisionAt = now + 1000; return;
      }
      const d = moveBot(bot, target.x, target.z, dt, 1.06);
      if (d < 12 && now >= (bot.attackAt || 0)) {
        bot.attackAt = now + 1250;
        target.hp -= 10 + bot.aggression * 8;
        if (target.hp <= 0) botDeath(target, bot);
      }
      return;
    }
  }

  function spawnCaravan(now) {
    let x = 0, z = 0;
    for (let i = 0; i < 30; i++) {
      x = (random() * 2 - 1) * 650;
      z = (random() * 2 - 1) * 650;
      if ([...world.botGarages.values()].every((g) => Math.hypot(g.x - x, g.z - z) > 220)) break;
    }
    const stock = {};
    CARAVAN_GOODS.forEach((g) => { stock[g.id] = g.stock; });
    world.caravan = { x, z, startedAt: now, expiresAt: now + 150000, stock };
    world.nextCaravanAt = now + 390000 + Math.floor(random() * 210000);
    io.to(room).emit('world:caravan', { caravan: world.caravan, nextCaravanAt: world.nextCaravanAt });
    botChat(null, '🚚 На карте появился караван! Разведчики уже проверяют его координаты.', true);
  }

  function maybeDiplomacy(now) {
    if (now < lastDiplomacyAt) return;
    lastDiplomacyAt = now + 90000 + Math.floor(random() * 60000);
    const pairs = [];
    for (let a = 0; a < CLANS.length; a++) for (let b = a + 1; b < CLANS.length; b++) {
      if (relation(a, b) > -20 && relation(a, b) < 20) pairs.push([a, b]);
    }
    if (!pairs.length) return;
    const [a, b] = pairs[Math.floor(random() * pairs.length)];
    // Diplomacy changes are gradual; a trade/help story can become a pact.
    setRelation(a, b, 34);
    const speaker = [...world.bots.values()].find((q) => q.clan === a);
    if (speaker) botChat(speaker, `Мы договорились о временном союзе с кланом «${CLANS[b]}». Пока не трогаем друг друга.`);
  }

  function reactToPlayerChat(player, message) {
    const text = String(message || '').toLocaleLowerCase('ru');
    const clan = player && Number.isInteger(player.clan) ? player.clan : null;
    const allies = [...world.bots.values()].filter((b) => clan != null && (b.clan === clan || isAlliedClan(b.clan, clan)) && !b.respawnAt);
    const closest = allies.sort((a, b) => Math.hypot(a.x - player.x, a.z - player.z) - Math.hypot(b.x - player.x, b.z - player.z));

    if (/(помог|помощ|атакуют|напали|защит)/i.test(text) && closest.length) {
      const responders = closest.slice(0, 3);
      responders.forEach((b) => setTask(b, 'assist', player.x, player.z, { assistPlayerId: player.id, targetBotId: null, targetGarageId: null }));
      botChat(responders[0], 'Принял! Я и ещё пара наших уже выдвигаемся к тебе.');
      return;
    }
    if (/(караван|торгов|редк)/i.test(text)) {
      const c = world.caravan;
      if (c) {
        const traders = [...world.bots.values()].filter((b) => b.greed > 0.5 && !b.respawnAt).slice(0, 4);
        traders.forEach((b) => setTask(b, 'caravan', c.x, c.z, { targetGarageId: null, targetBotId: null }));
        if (traders[0]) botChat(traders[0], 'Увидел сообщение. Проверяю запасы каравана и выезжаю.');
      } else if (closest[0]) botChat(closest[0], 'Каравана пока нет. Как только появится, сообщу.');
      return;
    }
    if (/(союз|объедин|альянс)/i.test(text) && clan != null) {
      const candidates = CLANS.map((_, i) => i).filter((i) => i !== clan && relation(i, clan) > -20 && !isAlliedClan(i, clan));
      if (candidates.length) {
        const other = candidates[0];
        setRelation(clan, other, 35);
        const speaker = [...world.bots.values()].find((b) => b.clan === other);
        if (speaker) botChat(speaker, `Договорились о перемирии с твоим кланом. Посмотрим, как пойдёт торговля.`);
      }
    }
  }

  function serializableState() {
    return {
      version: 3,
      savedAt: Date.now(),
      environment: world.environment || null,
      bots: [...world.bots.values(), ...world.botReserve.values()],
      botGarages: [...world.botGarages.values()],
      playerGarages: [...world.playerGarages.values()],
      resources: world.resources,
      clanRelations: world.clanRelations,
      wars: world.wars,
      caravan: world.caravan,
      nextCaravanAt: world.nextCaravanAt
    };
  }

  function restoreState(data) {
    if (!data || ![1, 2, 3].includes(data.version) || !Array.isArray(data.bots) || !Array.isArray(data.botGarages)) return false;
    world.bots = new Map(data.bots.map((b) => [b.id, b]));
    world.botReserve = new Map();
    world.botGarages = new Map(data.botGarages.map((g) => [g.id, g]));
    world.playerGarages = new Map(Array.isArray(data.playerGarages) ? data.playerGarages.filter((g) => g && g.id).map((g) => [g.id, g]) : []);
    world.resources = Array.isArray(data.resources) ? data.resources : [];
    world.clanRelations = data.clanRelations || {};
    world.wars = Array.isArray(data.wars) ? data.wars : [];
    world.caravan = data.caravan && data.caravan.expiresAt > Date.now() ? data.caravan : null;
    world.nextCaravanAt = safeNum(data.nextCaravanAt, Date.now() + 120000);
    if (data.environment && typeof data.environment === 'object') world.environment = data.environment;
    if (!world.resources.length) resourceSeed();
    setHumanCount(world.players.size);
    return true;
  }

  async function initDatabase() {
    if (!pool) return false;
    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS arena3d_world_state (
        world_id TEXT PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      const result = await pool.query('SELECT data FROM arena3d_world_state WHERE world_id=$1', ['life-main']);
      if (result.rows.length && restoreState(result.rows[0].data)) {
        persistenceReady = true;
        console.log('[bot-world] Restored persistent NPC world from PostgreSQL');
      } else {
        seedWorld();
        // Enable persistence before the first write; persistNow intentionally
        // refuses writes until initialization has passed this point.
        persistenceReady = true;
        const saved = await persistNow();
        if (!saved) throw new Error('initial NPC world save failed');
        console.log('[bot-world] Created a new persistent NPC world');
      }
      return true;
    } catch (error) {
      persistenceReady = false;
      persistenceError = error;
      console.error('[bot-world] PostgreSQL world persistence unavailable:', error.message);
      return false;
    }
  }

  async function persistNow() {
    if (!pool || !persistenceReady) return false;
    try {
      await pool.query(
        `INSERT INTO arena3d_world_state(world_id,data,updated_at) VALUES($1,$2::jsonb,NOW())
         ON CONFLICT(world_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()`,
        ['life-main', JSON.stringify(serializableState())]
      );
      return true;
    } catch (error) {
      persistenceError = error;
      console.error('[bot-world] Save failed:', error.message);
      return false;
    }
  }

  function emitWorldSnapshot(force = false) {
    const now = Date.now();
    if (!force && now - lastSnapshotAt < 650) return;
    lastSnapshotAt = now;
    io.to(room).emit('world:bots', snapshot());
  }

  function counts(humanCount = 0) {
    return {
      playerCount: humanCount,
      botCount: world.bots.size,
      totalCount: humanCount + world.bots.size,
      targetTotal: WORLD_TARGET,
      maxPlayers: MAX_WORLD_ENTITIES,
      humanLimit: MAX_WORLD_ENTITIES
    };
  }

  // Keep the active world close to 40 total participants. Human players are
  // never capped below the global 50-slot limit: inactive NPCs are parked in
  // botReserve with their inventories, clan, garage links and relationships intact.
  function setHumanCount(humanCount = 0) {
    const humans = clamp(safeInt(humanCount), 0, MAX_WORLD_ENTITIES);
    const desiredActiveBots = Math.max(0, Math.min(BOT_COUNT, WORLD_TARGET - humans, MAX_WORLD_ENTITIES - humans));

    while (world.bots.size > desiredActiveBots) {
      // Prefer parking bots that are not currently fighting or defending.
      const candidates = [...world.bots.values()].sort((a, b) => {
        const score = (bot) => (['fight', 'fightPlayer', 'raid', 'defend', 'assist'].includes(bot.state) ? 100 : 0) + (bot.cargo && Object.values(bot.cargo).some((n) => n > 0) ? 20 : 0);
        return score(a) - score(b);
      });
      const bot = candidates[0];
      if (!bot) break;
      world.bots.delete(bot.id);
      world.botReserve.set(bot.id, bot);
    }

    while (world.bots.size < desiredActiveBots && world.botReserve.size) {
      // Resume a parked NPC without resetting its position, health, inventory or goal.
      const bot = world.botReserve.values().next().value;
      world.botReserve.delete(bot.id);
      world.bots.set(bot.id, bot);
    }

    emitCounts(humans);
    emitWorldSnapshot(true);
    if (persistenceReady) persistNow();
    return { humanCount: humans, botCount: world.bots.size, totalCount: humans + world.bots.size, maxPlayers: MAX_WORLD_ENTITIES };
  }

  function tickWorld() {
    const now = Date.now();
    const dt = 0.35;

    // Virtual resource fields replenish after being exhausted.
    for (const node of world.resources) {
      if (node.amount <= 0.5 && node.respawnAt && node.respawnAt <= now) {
        node.amount = node.max;
        node.respawnAt = 0;
      }
    }

    if (world.caravan && world.caravan.expiresAt <= now) {
      world.caravan = null;
      io.to(room).emit('world:caravan', { caravan: null, nextCaravanAt: world.nextCaravanAt });
      botChat(null, 'Караван уехал. Следующий торговый караван появится позже.', true);
    }
    if (!world.caravan && world.nextCaravanAt <= now) spawnCaravan(now);

    // Rebuild destroyed NPC outposts after a long cooldown; the main base is retained.
    for (const g of world.botGarages.values()) {
      if (g.destroyedAt && g.rebuildAt && g.rebuildAt <= now) {
        g.destroyedAt = 0; g.hp = Math.round(g.max * 0.62); g.lastAttackedAt = 0; g.lastAttackerId = null;
        g.rebuildAt = 0;
        const defender = [...world.bots.values()].find((b) => b.clan === g.clan);
        if (defender) botChat(defender, 'Мы восстановили гараж. Нужно укрепить оборону.');
      }
    }

    maybeDiplomacy(now);
    for (const bot of world.bots.values()) tickBot(bot, dt, now);

    if (now - lastSnapshotAt >= 650) emitWorldSnapshot();
    if (now - lastSaveAt >= 15000) {
      lastSaveAt = now;
      if (persistenceReady) persistNow();
    }
  }

  seedWorld();
  const timer = setInterval(tickWorld, 350);
  timer.unref?.();

  return {
    snapshot,
    counts,
    emitCounts,
    setHumanCount,
    emitWorldSnapshot,
    initDatabase,
    persistNow,
    reactToPlayerChat,
    botChat,
    isEnemyClan,
    isAlliedClan,
    get persistenceReady() { return persistenceReady; },
    get persistenceError() { return persistenceError; },
    stop() { clearInterval(timer); }
  };
}

module.exports = { createBotDirector, BOT_COUNT, MAX_WORLD_ENTITIES, WORLD_TARGET };
