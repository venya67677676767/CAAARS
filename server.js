'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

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
const MAX_HUMAN_PLAYERS = 50;
const POSE_RATE_MS = 45; // max ~22 pose packets/sec per player
const CHAT_COOLDOWN_MS = 1200;
const CHAT_MAX_LENGTH = 180;

const world = {
  players: new Map(),
  leaderId: null,
  caravan: null,
  nextCaravanAt: Date.now() + 210000,
  createdAt: Date.now()
};

app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  maxAge: '1h'
}));
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    game: 'Arena Mashin 3D',
    version: '41.0.0',
    world: WORLD_ID,
    onlinePlayers: world.players.size,
    maxPlayers: MAX_HUMAN_PLAYERS,
    caravanActive: !!world.caravan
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
  return {
    id: p.id,
    name: p.name,
    bt: p.bt,
    clan: p.clan,
    x: p.x,
    z: p.z,
    th: p.th,
    s: p.s,
    hp: p.hp,
    max: p.max,
    updatedAt: p.updatedAt
  };
}
function publicWorldState() {
  return {
    playerCount: world.players.size,
    maxPlayers: MAX_HUMAN_PLAYERS,
    players: [...world.players.values()].map(safePlayer),
    caravan: world.caravan,
    nextCaravanAt: world.nextCaravanAt,
    leaderId: world.leaderId
  };
}
function broadcastCounts() {
  io.to(ROOM).emit('world:count', {
    playerCount: world.players.size,
    maxPlayers: MAX_HUMAN_PLAYERS
  });
}
function promoteLeader() {
  if (world.leaderId && world.players.has(world.leaderId)) return;
  world.leaderId = world.players.keys().next().value || null;
  io.to(ROOM).emit('world:leader', { leaderId: world.leaderId });
}

io.on('connection', (socket) => {
  socket.data.worldJoined = false;
  socket.data.lastPoseAt = 0;
  socket.data.lastChatAt = 0;

  socket.on('world:join', (payload = {}) => {
    if (socket.data.worldJoined) return;
    if (world.players.size >= MAX_HUMAN_PLAYERS) {
      socket.emit('world:full', { maxPlayers: MAX_HUMAN_PLAYERS });
      return;
    }

    const player = {
      id: socket.id,
      name: cleanName(payload.name),
      bt: Math.max(0, Math.min(11, Math.floor(num(payload.bt, 0, 0, 11)))),
      clan: Number.isInteger(payload.clan) && payload.clan >= 0 && payload.clan < 6 ? payload.clan : null,
      x: num(payload.x),
      z: num(payload.z),
      th: num(payload.th, 0, -Math.PI * 4, Math.PI * 4),
      s: 0,
      hp: 350,
      max: 350,
      updatedAt: Date.now()
    };

    socket.data.worldJoined = true;
    socket.join(ROOM);
    world.players.set(socket.id, player);
    if (!world.leaderId) world.leaderId = socket.id;

    socket.emit('world:joined', {
      playerId: socket.id,
      isLeader: world.leaderId === socket.id,
      ...publicWorldState()
    });
    socket.to(ROOM).emit('player:joined', safePlayer(player));
    broadcastCounts();
    console.log(`[world] ${player.name} joined (${world.players.size}/${MAX_HUMAN_PLAYERS})`);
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
    socket.to(ROOM).volatile.emit('player:pose', safePlayer(p));
  });

  socket.on('chat:send', (payload = {}) => {
    if (!socket.data.worldJoined) return;
    const now = Date.now();
    if (now - socket.data.lastChatAt < CHAT_COOLDOWN_MS) return;
    socket.data.lastChatAt = now;
    const p = world.players.get(socket.id);
    const message = String(payload.message || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, CHAT_MAX_LENGTH);
    if (!p || !message) return;
    io.to(ROOM).emit('chat:message', {
      id: `${socket.id}:${now}`,
      playerId: socket.id,
      name: p.name,
      message,
      at: now
    });
  });

  socket.on('caravan:spawn', (payload = {}) => {
    if (!socket.data.worldJoined || socket.id !== world.leaderId || world.caravan) return;
    const x = num(payload.x, 0, -720, 720);
    const z = num(payload.z, 0, -720, 720);
    const now = Date.now();
    world.caravan = { x, z, startedAt: now, expiresAt: now + 105000 };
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
    broadcastCounts();
    if (p) console.log(`[world] ${p.name} left the world (${world.players.size}/${MAX_HUMAN_PLAYERS})`);
  });

  socket.on('disconnect', () => {
    if (!socket.data.worldJoined) return;
    const p = world.players.get(socket.id);
    world.players.delete(socket.id);
    socket.to(ROOM).emit('player:left', { id: socket.id });
    if (world.leaderId === socket.id) promoteLeader();
    broadcastCounts();
    if (p) console.log(`[world] ${p.name} left (${world.players.size}/${MAX_HUMAN_PLAYERS})`);
  });
});

setInterval(() => {
  if (world.caravan && Date.now() >= world.caravan.expiresAt) {
    world.caravan = null;
    io.to(ROOM).emit('world:caravan', { caravan: null, nextCaravanAt: world.nextCaravanAt });
  }
  // Drop stale pose records only as a defensive measure; Socket.IO handles disconnects.
  const now = Date.now();
  for (const [id, player] of world.players) {
    if (now - player.updatedAt > 120000) player.updatedAt = now;
  }
}, 1000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Arena Mashin 3D v41 listening on port ${PORT}`);
});
