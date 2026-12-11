'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { promisify } = require('util');
const express = require('express');
const { Pool } = require('pg');
const { Server } = require('socket.io');
const { createBotDirector, MAX_WORLD_ENTITIES, WORLD_TARGET } = require('./botWorld');

const scryptAsync = promisify(crypto.scrypt);
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  serveClient: true,
  cors: { origin: true, methods: ['GET', 'POST'] },
  pingInterval: 25000,
  pingTimeout: 20000,
  maxHttpBufferSize: 1e5
});

const PORT = Number(process.env.PORT) || 3000;
const WORLD_ID = 'life-main';
const ROOM = `world:${WORLD_ID}`;
const MAX_TOTAL_PLAYERS = MAX_WORLD_ENTITIES;
const POSE_RATE_MS = 65;
const CHAT_COOLDOWN_MS = 1200;
const CHAT_MAX_LENGTH = 180;
const SESSION_DAYS = 30;
const MAX_SAVE_BYTES = 1_500_000;
const PLAYER_GARAGE_LIMIT = 120;
const WORLD_CLANS = ['Красные Волки','Синие Орлы','Зелёные Змеи','Золотые Львы','Фиолетовые Тени','Ледяные Клыки'];

app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

// Neon/PostgreSQL is used for durable account and progress storage. Render's
// free service filesystem is ephemeral, so account data is never stored there.
const databaseUrl = process.env.DATABASE_URL;
const pool = databaseUrl ? new Pool({
  connectionString: databaseUrl,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
}) : null;
let dbReady = false;
let dbInitError = null;

async function initDatabase() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS arena3d_users (
        id BIGSERIAL PRIMARY KEY,
        username TEXT NOT NULL,
        username_norm TEXT NOT NULL UNIQUE,
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS arena3d_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES arena3d_users(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS arena3d_sessions_user_idx ON arena3d_sessions(user_id);
      CREATE INDEX IF NOT EXISTS arena3d_sessions_expiry_idx ON arena3d_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS arena3d_saves (
        user_id BIGINT PRIMARY KEY REFERENCES arena3d_users(id) ON DELETE CASCADE,
        data JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    dbReady = true;
    console.log('[accounts] PostgreSQL tables are ready');
    if (botDirector) await botDirector.initDatabase();
  } catch (error) {
    dbInitError = error;
    console.error('[accounts] Database initialization failed:', error.message);
  }
}

function databaseRequired(_req, res, next) {
  if (!pool) return res.status(503).json({ error: 'database_not_configured', message: 'Сохранение аккаунтов ещё не подключено. Нужна переменная DATABASE_URL.' });
  if (!dbReady) return res.status(503).json({ error: 'database_not_ready', message: 'База данных ещё запускается. Попробуй снова через несколько секунд.' });
  next();
}

function normalizeUsername(value) {
  return String(value || '').normalize('NFKC').trim();
}
function validUsername(value) {
  return /^[\p{L}\p{N}_-]{3,18}$/u.test(value);
}
function tokenDigest(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}
function takeAuthToken(req) {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+([A-Za-z0-9_-]{30,100})$/i);
  return match ? match[1] : null;
}
async function requireAuth(req, res, next) {
  try {
    const token = takeAuthToken(req);
    if (!token) return res.status(401).json({ error: 'unauthorized', message: 'Войди в аккаунт.' });
    const result = await pool.query(
      `SELECT u.id, u.username FROM arena3d_sessions s
       JOIN arena3d_users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
      [tokenDigest(token)]
    );
    if (!result.rows.length) return res.status(401).json({ error: 'session_expired', message: 'Сессия закончилась. Войди снова.' });
    req.account = result.rows[0];
    req.accountTokenHash = tokenDigest(token);
    next();
  } catch (error) {
    console.error('[accounts] auth error:', error.message);
    res.status(500).json({ error: 'auth_failed', message: 'Не удалось проверить аккаунт.' });
  }
}

const attempts = new Map();
function authRateLimit(req, res, next) {
  const now = Date.now();
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  let item = attempts.get(ip);
  if (!item || now - item.start > 10 * 60 * 1000) item = { start: now, count: 0 };
  item.count++;
  attempts.set(ip, item);
  if (attempts.size > 2000) {
    for (const [key, value] of attempts) if (now - value.start > 20 * 60 * 1000) attempts.delete(key);
  }
  if (item.count > 12) return res.status(429).json({ error: 'rate_limited', message: 'Слишком много попыток. Попробуй позже.' });
  next();
}

async function issueSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await pool.query('INSERT INTO arena3d_sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)', [tokenDigest(token), userId, expiresAt]);
  return { token, expiresAt: expiresAt.toISOString() };
}

app.post('/api/account/register', databaseRequired, authRateLimit, async (req, res) => {
  try {
    const username = normalizeUsername(req.body && req.body.username);
    const password = String(req.body && req.body.password || '');
    const passwordConfirm = String(req.body && req.body.passwordConfirm || '');
    if (!validUsername(username)) {
      return res.status(400).json({ error: 'invalid_username', message: 'Имя аккаунта: 3–18 символов, только буквы, цифры, _ и -.' });
    }
    if (password !== passwordConfirm) {
      return res.status(400).json({ error: 'password_mismatch', message: 'Пароли не совпадают. Повтори пароль ещё раз.' });
    }
    if (password.length < 8 || Buffer.byteLength(password, 'utf8') > 128) {
      return res.status(400).json({ error: 'invalid_password', message: 'Пароль должен содержать не менее 8 символов и не более 128 байт.' });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = await scryptAsync(password, salt, 64);
    const result = await pool.query(
      'INSERT INTO arena3d_users(username,username_norm,password_salt,password_hash) VALUES($1,$2,$3,$4) RETURNING id,username',
      [username, username.toLocaleLowerCase('und'), salt, Buffer.from(hash).toString('hex')]
    );
    const user = result.rows[0];
    const session = await issueSession(user.id);
    res.status(201).json({ token: session.token, expiresAt: session.expiresAt, account: { username: user.username } });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'username_taken', message: 'Это имя уже занято. Выбери другое.' });
    console.error('[accounts] register error:', error.message);
    res.status(500).json({ error: 'register_failed', message: 'Не удалось создать аккаунт.' });
  }
});

app.post('/api/account/login', databaseRequired, authRateLimit, async (req, res) => {
  try {
    const username = normalizeUsername(req.body && req.body.username);
    const password = String(req.body && req.body.password || '');
    if (Buffer.byteLength(password, 'utf8') > 128) {
      return res.status(400).json({ error: 'invalid_password', message: 'Пароль слишком длинный.' });
    }
    const result = await pool.query(
      'SELECT id,username,password_salt,password_hash FROM arena3d_users WHERE username_norm=$1',
      [username.toLocaleLowerCase('und')]
    );
    if (!result.rows.length) return res.status(401).json({ error: 'bad_credentials', message: 'Неверное имя аккаунта или пароль.' });
    const user = result.rows[0];
    const supplied = Buffer.from(await scryptAsync(password, user.password_salt, 64));
    const stored = Buffer.from(user.password_hash, 'hex');
    if (supplied.length !== stored.length || !crypto.timingSafeEqual(supplied, stored)) {
      return res.status(401).json({ error: 'bad_credentials', message: 'Неверное имя аккаунта или пароль.' });
    }
    const session = await issueSession(user.id);
    await pool.query('DELETE FROM arena3d_sessions WHERE expires_at < NOW()');
    res.json({ token: session.token, expiresAt: session.expiresAt, account: { username: user.username } });
  } catch (error) {
    console.error('[accounts] login error:', error.message);
    res.status(500).json({ error: 'login_failed', message: 'Не удалось войти в аккаунт.' });
  }
});

app.get('/api/account/me', databaseRequired, requireAuth, (req, res) => {
  res.json({ account: { username: req.account.username } });
});

app.get('/api/account/save', databaseRequired, requireAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT data,updated_at FROM arena3d_saves WHERE user_id=$1', [req.account.id]);
    if (!result.rows.length) return res.json({ data: null, updatedAt: null });
    res.json({ data: result.rows[0].data, updatedAt: result.rows[0].updated_at });
  } catch (error) {
    console.error('[accounts] load save error:', error.message);
    res.status(500).json({ error: 'save_load_failed', message: 'Не удалось загрузить сохранение.' });
  }
});

app.put('/api/account/save', databaseRequired, requireAuth, async (req, res) => {
  try {
    const data = req.body && req.body.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return res.status(400).json({ error: 'invalid_save', message: 'Формат сохранения не распознан.' });
    }
    const serialized = JSON.stringify(data);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SAVE_BYTES) {
      return res.status(413).json({ error: 'save_too_large', message: 'Сохранение слишком большое.' });
    }
    await pool.query(
      `INSERT INTO arena3d_saves(user_id,data,updated_at) VALUES($1,$2::jsonb,NOW())
       ON CONFLICT(user_id) DO UPDATE SET data=EXCLUDED.data, updated_at=NOW()`,
      [req.account.id, serialized]
    );
    res.json({ ok: true, updatedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[accounts] save error:', error.message);
    res.status(500).json({ error: 'save_failed', message: 'Не удалось сохранить прогресс.' });
  }
});

app.delete('/api/account/save', databaseRequired, requireAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM arena3d_saves WHERE user_id=$1', [req.account.id]);
    res.json({ ok: true });
  } catch (error) {
    console.error('[accounts] delete save error:', error.message);
    res.status(500).json({ error: 'save_delete_failed', message: 'Не удалось удалить сохранение.' });
  }
});

app.post('/api/account/logout', databaseRequired, requireAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM arena3d_sessions WHERE token_hash=$1', [req.accountTokenHash]);
    res.json({ ok: true });
  } catch (error) {
    console.error('[accounts] logout error:', error.message);
    res.status(500).json({ error: 'logout_failed', message: 'Не удалось завершить сессию.' });
  }
});

const WEATHER_INTERVAL_MS = 10 * 60 * 1000;
const DAY_NIGHT_INTERVAL_MS = 5 * 60 * 1000;
const SEASON_ORDER = ['winter', 'spring', 'summer', 'autumn'];
function seasonIntervalMs() { return (15 + Math.random() * 5) * 60 * 1000; }
function chooseWeather(season, previous = null) {
  let choices = season === 'winter'
    ? [['snow', 48], ['clear', 18], ['fog', 18], ['storm', 16]]
    : season === 'spring'
      ? [['clear', 42], ['rain', 34], ['fog', 14], ['storm', 10]]
      : season === 'summer'
        ? [['clear', 54], ['rain', 18], ['storm', 18], ['fog', 10]]
        : [['rain', 34], ['fog', 26], ['storm', 20], ['clear', 20]];
  if (previous && choices.length > 1) { const different = choices.filter(([kind]) => kind !== previous); if (different.length) choices = different; }
  const total = choices.reduce((n, item) => n + item[1], 0);
  let roll = Math.random() * total;
  for (const [kind, weight] of choices) { roll -= weight; if (roll <= 0) return kind; }
  return choices[0][0];
}
function createEnvironmentState(now = Date.now()) {
  return {
    kind: 'snow', season: 'winter', time: 'day',
    weatherStartedAt: now, nextWeatherAt: now + WEATHER_INTERVAL_MS,
    seasonStartedAt: now, nextSeasonAt: now + seasonIntervalMs(),
    timeStartedAt: now, nextTimeAt: now + DAY_NIGHT_INTERVAL_MS,
    updatedAt: now
  };
}
function normalizeEnvironmentState(state, now = Date.now()) {
  const validWeather = new Set(['clear', 'rain', 'storm', 'snow', 'fog']);
  const env = state && typeof state === 'object' ? state : createEnvironmentState(now);
  if (!validWeather.has(env.kind)) env.kind = 'clear';
  if (!SEASON_ORDER.includes(env.season)) env.season = 'winter';
  if (env.time !== 'day' && env.time !== 'night') env.time = 'day';
  if (!Number.isFinite(Number(env.nextWeatherAt))) env.nextWeatherAt = now + WEATHER_INTERVAL_MS;
  if (!Number.isFinite(Number(env.nextSeasonAt))) env.nextSeasonAt = now + seasonIntervalMs();
  if (!Number.isFinite(Number(env.nextTimeAt))) env.nextTimeAt = now + DAY_NIGHT_INTERVAL_MS;
  if (!Number.isFinite(Number(env.weatherStartedAt))) env.weatherStartedAt = now;
  if (!Number.isFinite(Number(env.seasonStartedAt))) env.seasonStartedAt = now;
  if (!Number.isFinite(Number(env.timeStartedAt))) env.timeStartedAt = now;
  env.nextWeatherAt = Number(env.nextWeatherAt); env.nextSeasonAt = Number(env.nextSeasonAt); env.nextTimeAt = Number(env.nextTimeAt);
  env.weatherStartedAt = Number(env.weatherStartedAt); env.seasonStartedAt = Number(env.seasonStartedAt); env.timeStartedAt = Number(env.timeStartedAt);
  // Do not advance expired timestamps here. updateEnvironment() owns transitions
  // so it can broadcast every change to all clients and persist the new state.
  return env;
}
function publicEnvironment(env = world.environment, now = Date.now()) {
  return { ...env, serverTime: now, weatherIntervalMs: WEATHER_INTERVAL_MS, dayNightIntervalMs: DAY_NIGHT_INTERVAL_MS, seasonMinIntervalMs: 15 * 60 * 1000, seasonMaxIntervalMs: 20 * 60 * 1000 };
}

const world = {
  players: new Map(),
  leaderId: null,
  playerGarages: new Map(),
  caravan: null,
  nextCaravanAt: Date.now() + 210000,
  environment: createEnvironmentState(),
  createdAt: Date.now()
};
const botDirector = createBotDirector({ io, room: ROOM, world, pool });

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: '1h' }));
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    game: 'Arena Mashin 3D',
    version: '51.0.0',
    world: WORLD_ID,
    onlinePlayers: world.players.size,
    botPlayers: world.bots.size,
    totalPlayers: world.players.size + world.bots.size,
    targetWorldPopulation: WORLD_TARGET,
    maxPlayers: MAX_TOTAL_PLAYERS,
    humanPlayerLimit: MAX_TOTAL_PLAYERS,
    caravanActive: !!world.caravan,
    environment: publicEnvironment(world.environment),
    accountDatabase: !pool ? 'not_configured' : dbReady ? 'ready' : 'starting_or_error',
    worldPersistence: botDirector.persistenceReady ? 'postgres' : 'memory_only'
  });
});
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

function cleanName(value) {
  const name = String(value || 'Игрок').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 18);
  return name || 'Игрок';
}
function num(value, fallback = 0, min = -800, max = 800) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}
function safePlayer(p) {
  return { id: p.id, name: p.name, bt: p.bt, clan: p.clan, x: p.x, z: p.z, th: p.th, s: p.s, hp: p.hp, max: p.max, updatedAt: p.updatedAt };
}
function publicWorldState() {
  return { playerCount: world.players.size, maxPlayers: MAX_TOTAL_PLAYERS, humanLimit: MAX_TOTAL_PLAYERS, players: [...world.players.values()].map(safePlayer), ...botDirector.snapshot(), caravan: world.caravan, nextCaravanAt: world.nextCaravanAt, leaderId: world.leaderId };
}
function safeGarageId(value) {
  const id = String(value || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return id.length >= 3 ? id : `garage-${crypto.randomBytes(6).toString('hex')}`;
}
function garageNum(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}
function normalizeSharedGarage(raw, player, seed = false) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x), z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(z) || Math.abs(x) > 790 || Math.abs(z) > 790) return null;
  const requestedClan = Number(raw.clan);
  const clan = seed
    ? (Number.isInteger(requestedClan) && requestedClan >= 0 && requestedClan < WORLD_CLANS.length ? requestedClan : null)
    : (player && Number.isInteger(player.clan) && player.clan >= 0 && player.clan < WORLD_CLANS.length ? player.clan : null);
  const ownerName = seed
    ? (raw.ownerName ? cleanName(raw.ownerName) : (raw.owner != null && player ? player.name : null))
    : (player ? player.name : null);
  const lvl = Math.floor(garageNum(raw.lvl, 1, 1, 3));
  const main = !!raw.main;
  const maxFallback = (main ? 1800 : 600) + (lvl - 1) * (main ? 900 : 450);
  const stock = raw.st && typeof raw.st === 'object' ? raw.st : {};
  return {
    id: safeGarageId(raw.id), clan, ownerName, owner: ownerName,
    x: garageNum(x, 0, -790, 790), z: garageNum(z, 0, -790, 790),
    lvl, main, R: main ? 18 : 12,
    rot: garageNum(raw.rot, 0, -Math.PI * 4, Math.PI * 4),
    baseY: garageNum(raw.baseY, 0, -80, 100),
    hp: garageNum(raw.hp, maxFallback, 0, 100000),
    max: garageNum(raw.max, maxFallback, 1, 100000),
    st: { metal: garageNum(stock.metal, 0, 0, 100000), fuel: garageNum(stock.fuel, 0, 0, 100000), crystal: garageNum(stock.crystal, 0, 0, 100000) },
    security: garageNum(raw.security, 180, 0, 100000), armor: garageNum(raw.armor, 0, 0, 10),
    breachedUntil: garageNum(raw.breachedUntil, 0, 0, 1e15), looted: !!raw.looted,
    destroyedAt: 0, updatedAt: Date.now()
  };
}
function garageCanManage(g, player) {
  if (!g || !player) return false;
  const sameOwner = !!g.ownerName && g.ownerName.toLocaleLowerCase('und') === player.name.toLocaleLowerCase('und');
  const sameClan = player.clan != null && g.clan === player.clan;
  return sameOwner || sameClan;
}
function emitSharedGarageSnapshot() {
  botDirector.emitWorldSnapshot(true);
  if (botDirector.persistenceReady) botDirector.persistNow();
}
function broadcastCounts() {
  io.to(ROOM).emit('world:count', botDirector.counts(world.players.size));
}
function promoteLeader() {
  if (world.leaderId && world.players.has(world.leaderId)) return;
  world.leaderId = world.players.keys().next().value || null;
  io.to(ROOM).emit('world:leader', { leaderId: world.leaderId });
}

let lastEnvironmentPersistAt = 0;
function updateEnvironment(now = Date.now()) {
  const env = world.environment = normalizeEnvironmentState(world.environment, now);
  let changed = false;
  let guard = 0;
  while (guard++ < 2000) {
    const due = Math.min(env.nextWeatherAt, env.nextSeasonAt, env.nextTimeAt);
    if (due > now) break;
    if (env.nextSeasonAt === due) {
      const idx = SEASON_ORDER.indexOf(env.season);
      env.season = SEASON_ORDER[(idx + 1) % SEASON_ORDER.length];
      env.seasonStartedAt = due;
      env.nextSeasonAt = due + seasonIntervalMs();
      changed = true;
    }
    if (env.nextTimeAt === due) {
      env.time = env.time === 'day' ? 'night' : 'day';
      env.timeStartedAt = due;
      env.nextTimeAt = due + DAY_NIGHT_INTERVAL_MS;
      changed = true;
    }
    if (env.nextWeatherAt === due) {
      env.kind = chooseWeather(env.season, env.kind);
      env.weatherStartedAt = due;
      env.nextWeatherAt = due + WEATHER_INTERVAL_MS;
      changed = true;
    }
  }
  if (changed) {
    env.updatedAt = now;
    io.to(ROOM).emit('world:environment', { environment: publicEnvironment(env, now) });
    if (botDirector.persistenceReady && now - lastEnvironmentPersistAt > 2500) {
      lastEnvironmentPersistAt = now;
      botDirector.persistNow();
    }
    console.log(`[environment] ${env.season} / ${env.kind} / ${env.time}`);
  }
}

io.on('connection', (socket) => {
  socket.data.worldJoined = false;
  socket.data.lastPoseAt = 0;
  socket.data.lastChatAt = 0;

  socket.on('world:join', (payload = {}) => {
    if (socket.data.worldJoined) return;
    // Up to 50 real players are allowed. Bots yield slots while preserving
    // their complete state in the director's reserve, then return when players leave.
    if (world.players.size >= MAX_TOTAL_PLAYERS) {
      return socket.emit('world:full', { maxPlayers: MAX_TOTAL_PLAYERS, humanLimit: MAX_TOTAL_PLAYERS });
    }
    botDirector.setHumanCount(world.players.size + 1);
    const player = {
      id: socket.id,
      name: cleanName(payload.name),
      bt: Math.max(0, Math.min(11, Math.floor(num(payload.bt, 0, 0, 11)))),
      clan: Number.isInteger(payload.clan) && payload.clan >= 0 && payload.clan < 6 ? payload.clan : null,
      x: num(payload.x), z: num(payload.z), th: num(payload.th, 0, -Math.PI * 4, Math.PI * 4),
      s: 0, hp: 350, max: 350, updatedAt: Date.now()
    };
    if (Array.isArray(payload.initialGarages) && payload.initialGarages.length) {
      const hasMainByClan = new Set([...world.playerGarages.values()].filter((g) => g.main && g.clan != null).map((g) => g.clan));
      for (const raw of payload.initialGarages.slice(0, 50)) {
        const record = normalizeSharedGarage(raw, player, true);
        if (!record || world.playerGarages.has(record.id)) continue;
        // Existing server clan headquarters win over per-device starter copies.
        if (record.ownerName == null && record.clan != null && hasMainByClan.has(record.clan)) continue;
        if (record.main && record.clan != null) hasMainByClan.add(record.clan);
        if (world.playerGarages.size >= PLAYER_GARAGE_LIMIT) break;
        world.playerGarages.set(record.id, record);
      }
    }
    socket.data.worldJoined = true;
    socket.join(ROOM);
    world.players.set(socket.id, player);
    if (!world.leaderId) world.leaderId = socket.id;
    socket.emit('world:joined', { playerId: socket.id, isLeader: world.leaderId === socket.id, ...publicWorldState(), environment: publicEnvironment(world.environment) });
    socket.to(ROOM).emit('player:joined', safePlayer(player));
    broadcastCounts();
    botDirector.emitWorldSnapshot(true);
    console.log(`[world] ${player.name} joined (${world.players.size} humans + ${world.bots.size} bots)`);
  });

  socket.on('player:pose', (payload = {}) => {
    if (!socket.data.worldJoined) return;
    const now = Date.now();
    if (now - socket.data.lastPoseAt < POSE_RATE_MS) return;
    socket.data.lastPoseAt = now;
    const p = world.players.get(socket.id);
    if (!p) return;
    p.x = num(payload.x, p.x, -790, 790);
    p.z = num(payload.z, p.z, -790, 790);
    p.th = num(payload.th, p.th, -Math.PI * 4, Math.PI * 4);
    p.s = num(payload.s, 0, -45, 45);
    p.bt = Math.max(0, Math.min(11, Math.floor(num(payload.bt, p.bt, 0, 11))));
    p.clan = Number.isInteger(payload.clan) && payload.clan >= 0 && payload.clan < 6 ? payload.clan : null;
    p.hp = num(payload.hp, p.hp, 0, 5000);
    p.max = num(payload.max, p.max, 1, 5000);
    p.name = cleanName(payload.name || p.name);
    p.updatedAt = now;
    // Reliable pose delivery: unlike volatile packets, position updates are queued
    // while polling transport is busy, so mobile clients do not silently miss them.
    socket.to(ROOM).emit('player:pose', safePlayer(p));
  });

  socket.on('chat:send', (payload = {}) => {
    if (!socket.data.worldJoined) return;
    const now = Date.now();
    if (now - socket.data.lastChatAt < CHAT_COOLDOWN_MS) return;
    socket.data.lastChatAt = now;
    const p = world.players.get(socket.id);
    const message = String(payload.message || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, CHAT_MAX_LENGTH);
    if (!p || !message) return;
    io.to(ROOM).emit('chat:message', { id: `${socket.id}:${now}`, playerId: socket.id, senderType: 'player', name: p.name, clan: p.clan, teamName: p.clan == null ? 'Одиночка' : (['Красные Волки','Синие Орлы','Зелёные Змеи','Золотые Львы','Фиолетовые Тени','Ледяные Клыки'][p.clan] || 'Команда'), message, at: now });
    botDirector.reactToPlayerChat(p, message);
  });

  // Server-owned clan garage registry. Every join/snapshot receives the same list,
  // so overhead clan signs are attached to one shared garage identity on every device.
  socket.on('garage:upsert', (payload = {}) => {
    if (!socket.data.worldJoined) return;
    const player = world.players.get(socket.id);
    const raw = payload && (payload.garage || payload);
    if (!player || !raw || typeof raw !== 'object') return;
    const id = safeGarageId(raw.id);
    const existing = world.playerGarages.get(id);
    if (existing) {
      if (!garageCanManage(existing, player)) return;
      const next = normalizeSharedGarage({ ...existing, ...raw, id }, player, false);
      if (!next) return;
      // Keep the server identity and original location stable; clients cannot move a garage remotely.
      next.id = existing.id;
      next.x = existing.x; next.z = existing.z;
      world.playerGarages.set(id, next);
    } else {
      if (world.playerGarages.size >= PLAYER_GARAGE_LIMIT) return;
      const x = Number(raw.x), z = Number(raw.z);
      if (!Number.isFinite(x) || !Number.isFinite(z) || Math.hypot(player.x - x, player.z - z) > 42) return;
      const next = normalizeSharedGarage({ ...raw, id }, player, false);
      if (!next) return;
      if (next.main && next.clan != null) {
        for (const g of world.playerGarages.values()) if (g.clan === next.clan && g.main) { g.main = false; g.R = 12; }
      }
      world.playerGarages.set(id, next);
    }
    emitSharedGarageSnapshot();
  });

  socket.on('garage:destroy', (payload = {}) => {
    if (!socket.data.worldJoined) return;
    const player = world.players.get(socket.id);
    const id = String(payload && payload.id || '').slice(0, 64);
    const garage = world.playerGarages.get(id);
    if (!player || !garage) return;
    const authorized = garageCanManage(garage, player) || Math.hypot(player.x - garage.x, player.z - garage.z) <= garage.R + 48;
    if (!authorized) return;
    world.playerGarages.delete(id);
    emitSharedGarageSnapshot();
    io.to(ROOM).emit('world:garageDestroyed', { id, at: Date.now() });
  });

  socket.on('caravan:spawn', (payload = {}) => {
    if (!socket.data.worldJoined || socket.id !== world.leaderId || world.caravan) return;
    const x = num(payload.x, 0, -720, 720);
    const z = num(payload.z, 0, -720, 720);
    const now = Date.now();
    world.caravan = { x, z, startedAt: now, expiresAt: now + 150000, stock: { drill: 2, c4: 3, carArmor: 3, garageArmor: 2, cargoBody: 2 } };
    world.nextCaravanAt = world.caravan.expiresAt + 300000 + Math.floor(Math.random() * 240000);
    io.to(ROOM).emit('world:caravan', { caravan: world.caravan, nextCaravanAt: world.nextCaravanAt });
  });

  socket.on('world:leave', () => {
    if (!socket.data.worldJoined) return;
    const p = world.players.get(socket.id);
    world.players.delete(socket.id);
    socket.to(ROOM).emit('player:left', { id: socket.id });
    socket.leave(ROOM);
    socket.data.worldJoined = false;
    if (world.leaderId === socket.id) promoteLeader();
    botDirector.setHumanCount(world.players.size);
    broadcastCounts();
    if (p) console.log(`[world] ${p.name} left the world (${world.players.size} humans + ${world.bots.size} bots)`);
  });

  socket.on('disconnect', () => {
    if (!socket.data.worldJoined) return;
    const p = world.players.get(socket.id);
    world.players.delete(socket.id);
    socket.to(ROOM).emit('player:left', { id: socket.id });
    if (world.leaderId === socket.id) promoteLeader();
    botDirector.setHumanCount(world.players.size);
    broadcastCounts();
    if (p) console.log(`[world] ${p.name} left (${world.players.size} humans + ${world.bots.size} bots)`);
  });
});

// One authoritative world clock drives weather, day/night and seasons for every client.
// Player clients can observe this state but have no event to change it.
setInterval(() => updateEnvironment(Date.now()), 1000).unref();

// A periodic authoritative roster corrects any missed join/pose event and lets
// clients recover after short mobile-network stalls. Kept deliberately low-rate.
setInterval(() => {
  if (world.players.size > 0) {
    io.to(ROOM).emit('world:players', {
      players: [...world.players.values()].map(safePlayer),
      serverTime: Date.now()
    });
    botDirector.emitWorldSnapshot();
  }
}, 1000).unref();

setInterval(() => {
  if (world.caravan && Date.now() >= world.caravan.expiresAt) {
    world.caravan = null;
    io.to(ROOM).emit('world:caravan', { caravan: null, nextCaravanAt: world.nextCaravanAt });
  }
}, 1000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Arena Mashin 3D v51.0 listening on port ${PORT}`);
  if (!pool) console.warn('[accounts] DATABASE_URL is not set; account endpoints are disabled until PostgreSQL is connected');
  else initDatabase().then(() => { world.environment = normalizeEnvironmentState(world.environment); botDirector.persistNow(); });
});

process.on('SIGTERM', async () => {
  try { if (pool) await pool.end(); } catch (_) {}
  server.close(() => process.exit(0));
});
