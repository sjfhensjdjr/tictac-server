// Tic Tac Arena — сервер комнат (Socket.IO). Render: Start Command: node server.js
// Режимы: classic (без врагов), survival (волны + общая база), zombie (вечная погоня).
const http = require('http');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 12;
const REVIVE_TIME = 60;    // секунд, которые союзник должен защищать упавшего
const REVIVE_RANGE = 5;    // метров до упавшего
const rooms = new Map();

const MODES = {
  survival: { waveEvery: 30, speed: 3.2, hp: 60, ringMin: 38, ringMax: 44, hurtRange: 1.6, hurtDps: 12,
              base: { x: 0, z: 0, maxHp: 1000, dps: 20 } },
  zombie:   { speed: 2.3, hp: 40, ringMin: 28, ringMax: 34, hurtRange: 1.4, hurtDps: 16, maxZombies: 50 }
};

const httpServer = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('Tic Tac Arena server OK'); });
const io = new Server(httpServer, { cors: { origin: '*' }, pingInterval: 10000, pingTimeout: 20000 });

const makeCode = () => { let c; do { c = Math.random().toString(36).slice(2, 7).toUpperCase(); } while (rooms.has(c)); return c; };
const publicRooms = () => [...rooms.values()].filter(r => r.players.length < MAX_PLAYERS)
  .map(r => ({ id: r.id, name: r.name || '', host: r.host, players: r.players, phase: r.phase, map: r.map, mode: r.mode }));
const broadcastList = () => io.emit('rooms:update', { rooms: publicRooms() });
const roomOf = s => rooms.get(s.data.room);
const playerOf = (room, id) => room.players.find(p => p.id === id);
const members = room => [...room.sockets.values()];
const aliveOf = room => members(room).filter(s => s.data.pos && !s.data.down);

// ---------- движок выживания / зомби ----------
function startEngine(room) {
  stopEngine(room);
  const M = MODES[room.mode];
  room.surv = { M, t: 0, wave: 0, nextWave: 0, baseHp: M.base ? M.base.maxHp : 0, enemies: [], nextId: 1, over: false, spawnAcc: 0, startedAt: Date.now() };
  room.phase = 'match';
  room.timer = setInterval(() => tick(room), 100);
  tick(room);
}
function stopEngine(room) {
  if (room.timer) clearInterval(room.timer);
  room.timer = null; room.surv = null;
}
function addEnemy(room, nearPlayer, hpOverride) {
  const sv = room.surv, M = sv.M;
  let cx = 0, cz = 0;
  if (room.mode === 'zombie') { const pl = aliveOf(room); if (!pl.length) return; const p = pl[Math.floor(Math.random() * pl.length)]; cx = p.data.pos[0]; cz = p.data.pos[2]; }
  else { cx = M.base.x; cz = M.base.z; }
  const a = Math.random() * Math.PI * 2, R = M.ringMin + Math.random() * (M.ringMax - M.ringMin);
  const hp = hpOverride || (room.mode === 'survival' ? M.hp + sv.wave * 5 : M.hp + Math.floor(sv.t / 30) * 4);
  sv.enemies.push({ id: sv.nextId++, x: cx + Math.cos(a) * R, z: cz + Math.sin(a) * R, hp, max: hp });
}
function tick(room) {
  const sv = room.surv; if (!sv || sv.over) return;
  const M = sv.M, dt = 0.1;
  sv.t += dt;
  const pl = aliveOf(room);

  // спавн
  if (sv.baseHp <= 0 && M.base) { sv.baseDownT = (sv.baseDownT || 0) + dt; if (sv.baseDownT >= 20) { sv.baseHp = M.base.maxHp; sv.baseDownT = 0; io.to(room.id).emit('surv:info', { text: 'База восстановлена' }); } }
  if (room.mode === 'survival') {
    if (sv.t >= sv.nextWave) { sv.wave++; sv.nextWave = sv.t + M.waveEvery; const n = 2 + (sv.wave - 1) * 2; for (let i = 0; i < n; i++) addEnemy(room); }
  } else {
    sv.spawnAcc += dt * Math.min(2.5, 0.4 + sv.t / 60);
    while (sv.spawnAcc >= 1 && sv.enemies.length < M.maxZombies) { sv.spawnAcc -= 1; addEnemy(room); }
    if (sv.spawnAcc > 1) sv.spawnAcc = 1;
  }

  // движение и урон
  const hurt = new Map();
  for (const e of sv.enemies) {
    let near = null, nd = 1e9;
    for (const s of pl) { const d = Math.hypot(s.data.pos[0] - e.x, s.data.pos[2] - e.z); if (d < nd) { nd = d; near = s; } }
    if (near && nd <= M.hurtRange) { hurt.set(near.id, (hurt.get(near.id) || 0) + M.hurtDps * dt); continue; }
    let tx, tz;
    if (room.mode === 'survival') {
      tx = M.base.x; tz = M.base.z;
      if (Math.hypot(tx - e.x, tz - e.z) <= 3) { if (sv.baseHp > 0) sv.baseHp -= M.base.dps * dt; continue; }
    } else {
      if (!near) continue;
      tx = near.data.pos[0]; tz = near.data.pos[2];
    }
    const dx = tx - e.x, dz = tz - e.z, d = Math.hypot(dx, dz) || 1, step = Math.min(M.speed * dt, d);
    e.x += dx / d * step; e.z += dz / d * step;
  }
  for (const [sid, dmg] of hurt) { const s = room.sockets.get(sid); if (s) s.emit('surv:hurt', { dmg: Math.round(dmg * 10) / 10 }); }
  sv.enemies = sv.enemies.filter(e => e.hp > 0);

  // возрождение: союзник рядом защищает упавшего REVIVE_TIME секунд
  for (const s of members(room)) {
    if (!s.data.down) continue;
    const helpers = pl.filter(h => h.id !== s.id && Math.hypot(h.data.pos[0] - s.data.pos[0], h.data.pos[2] - s.data.pos[2]) <= REVIVE_RANGE);
    s.data.reviveT = helpers.length ? (s.data.reviveT || 0) + dt : Math.max(0, (s.data.reviveT || 0) - dt * 0.5);
    if (s.data.reviveT >= REVIVE_TIME) { s.data.down = false; s.data.reviveT = 0; s.emit('surv:revive'); }
  }

  // конец игры
  const total = members(room).length;
  // бесконечный режим: если все упали — команда поднимается через 10 с на месте старта
  if (total > 0 && pl.length === 0) { sv.wipeT = (sv.wipeT || 0) + dt; if (sv.wipeT >= 10) { sv.wipeT = 0; for (const s of members(room)) { s.data.down = false; s.data.reviveT = 0; s.emit('surv:respawn'); } } }
  else sv.wipeT = 0;

  const downs = members(room).filter(s => s.data.down).map(s => ({ id: s.id, p: +((s.data.reviveT || 0) / REVIVE_TIME).toFixed(2) }));
  io.to(room.id).emit('surv:state', {
    mode: room.mode, wave: sv.wave, t: Math.round(sv.t), baseHp: Math.round(sv.baseHp), baseMax: M.base ? M.base.maxHp : 0, over: false,
    enemies: sv.enemies.map(e => ({ id: e.id, x: +e.x.toFixed(2), z: +e.z.toFixed(2), hp: Math.round(e.hp), max: e.max })),
    downs
  });
}
function endEngine(room, reason) {
  const sv = room.surv; if (!sv) return;
  sv.over = true;
  stopEngine(room);
  room.phase = 'lobby';
  io.to(room.id).emit('match:ended', { winner: reason });
  io.to(room.id).emit('room:update', room);
  broadcastList();
}

// ---------- комнаты ----------
function leaveRoom(socket, notify = true) {
  const room = roomOf(socket);
  if (!room) return;
  socket.leave(room.id);
  socket.data.room = null; socket.data.down = false; socket.data.pos = null;
  room.sockets.delete(socket.id);
  room.players = room.players.filter(p => p.id !== socket.id);
  if (room.players.length === 0) { stopEngine(room); rooms.delete(room.id); broadcastList(); return; }
  if (room.host === socket.id) room.host = room.players[0].id;
  if (notify) { io.to(room.id).emit('player:left', { id: socket.id }); io.to(room.id).emit('room:update', room); }
  broadcastList();
}

io.on('connection', socket => {
  socket.data = { profile: { name: 'Игрок', color: '#7ce1d0', outfit: {} }, room: null, pos: null, down: false, reviveT: 0 };
  socket.emit('server:ready', { profileId: socket.id });

  socket.on('profile:set', p => {
    if (!p || typeof p !== 'object') return;
    socket.data.profile = { name: String(p.name || 'Игрок').slice(0, 14), color: String(p.color || '#7ce1d0'), outfit: p.outfit || {} };
    const room = roomOf(socket);
    if (room) { const me = playerOf(room, socket.id); if (me) { me.name = socket.data.profile.name; me.color = socket.data.profile.color; } io.to(room.id).emit('room:update', room); }
  });

  socket.on('room:list', cb => { if (typeof cb === 'function') cb(publicRooms()); });

  socket.on('room:create', (opts, cb) => {
    leaveRoom(socket, false);
    const code = makeCode(), prof = socket.data.profile;
    const mode = opts?.mode === 'survival' || opts?.mode === 'zombie' ? opts.mode : 'classic';
    const name = String(opts?.name || '').trim().slice(0, 20);
    const room = { id: code, name, host: socket.id, map: (opts && opts.map) || 0, phase: 'lobby', mode, surv: null, timer: null,
      botsEnabled: true, modPack: opts?.modPack || null,
      players: [{ id: socket.id, name: prof.name, color: prof.color, kills: 0 }], sockets: new Map([[socket.id, socket]]) };
    rooms.set(code, room); socket.join(code); socket.data.room = code;
    cb?.({ ok: true, room: publicRoom(room) }); io.to(code).emit('room:update', publicRoom(room)); broadcastList();
  });

  socket.on('room:join', (opts, cb) => {
    const raw = String(opts?.roomId || '').trim();
    // вход по коду или по названию комнаты (без учёта регистра)
    const room = rooms.get(raw.toUpperCase()) || [...rooms.values()].find(r => r.name && r.name.toLowerCase() === raw.toLowerCase());
    const code = room ? room.id : raw.toUpperCase();
    if (!room) return cb?.({ ok: false, error: 'Комната не найдена' });
    if (room.players.length >= MAX_PLAYERS) return cb?.({ ok: false, error: 'Комната заполнена' });
    if (room.players.some(p => p.id === socket.id)) return cb?.({ ok: true, room: publicRoom(room) });
    leaveRoom(socket, false);
    const prof = socket.data.profile;
    room.players.push({ id: socket.id, name: prof.name, color: prof.color, kills: 0 });
    room.sockets.set(socket.id, socket);
    socket.join(code); socket.data.room = code;
    cb?.({ ok: true, room: publicRoom(room) });
    socket.to(code).emit('player:joined', { name: prof.name });
    io.to(code).emit('room:update', publicRoom(room));
    if (room.phase === 'match') socket.emit('match:started', { map: room.map, modPack: room.modPack, botsEnabled: room.botsEnabled, mode: room.mode });
    broadcastList();
  });

  socket.on('room:leave', () => leaveRoom(socket));

  // Друг: онлайн ли и в какой комнате (id друга = его id на сервере)
  socket.on('friend:locate', (d, cb) => {
    if (typeof cb !== 'function') return;
    const other = io.sockets.sockets.get(String(d?.id || ''));
    if (!other) return cb({ online: false });
    cb({ online: true, room: other.data.room || null });
  });

  socket.on('match:start', opts => {
    const room = roomOf(socket);
    if (!room || room.host !== socket.id) return;
    if (opts?.modPack) room.modPack = opts.modPack;
    if (typeof opts?.botsEnabled === 'boolean') room.botsEnabled = opts.botsEnabled;
    for (const s of members(room)) { s.data.down = false; s.data.reviveT = 0; }
    socket.to(room.id).emit('match:started', { map: room.map, modPack: room.modPack, botsEnabled: room.botsEnabled, mode: room.mode });
    if (room.mode === 'classic') room.phase = 'match'; else startEngine(room);
    io.to(room.id).emit('room:update', publicRoom(room)); broadcastList();
  });

  socket.on('match:end', opts => {
    const room = roomOf(socket);
    if (!room || room.host !== socket.id) return;
    stopEngine(room); room.phase = 'lobby';
    socket.to(room.id).emit('match:ended', { winner: opts?.winner });
    io.to(room.id).emit('room:update', publicRoom(room)); broadcastList();
  });

  socket.on('mod:sync', pack => { const room = roomOf(socket); if (!room) return; room.modPack = pack; socket.to(room.id).emit('mod:sync', pack); });

  // Попадание по врагу (решает сервер)
  socket.on('surv:hit', d => {
    const room = roomOf(socket); if (!room || !room.surv || room.surv.over || !d) return;
    const e = room.surv.enemies.find(x => x.id === d.id); if (!e) return;
    e.hp -= Math.min(200, Math.max(0, +d.dmg || 0));
    if (e.hp <= 0) { const me = playerOf(room, socket.id); if (me) me.kills++; io.to(room.id).emit('room:update', publicRoom(room)); }
  });

  // Игрок упал: ждёт, пока союзник его поднимет
  socket.on('surv:down', () => { if (roomOf(socket)?.surv) { socket.data.down = true; socket.data.reviveT = 0; } });

  // Позиции и события
  socket.on('game:event', payload => {
    const room = roomOf(socket); if (!room || !payload || typeof payload !== 'object') return;
    payload.id = socket.id;
    if (payload.type === 'pos' && Array.isArray(payload.pos) && payload.pos.length === 3) socket.data.pos = payload.pos.map(Number);
    if (payload.type === 'kill') { const me = playerOf(room, socket.id); if (me) me.kills++; io.to(room.id).emit('room:update', publicRoom(room)); }
    if (payload.type === 'mod_sync' && payload.pack) room.modPack = payload.pack;
    socket.to(room.id).emit('game:event', payload);
  });

  socket.on('disconnect', () => leaveRoom(socket));
});

// публичное представление комнаты (без внутренних полей)
function publicRoom(r) { return { id: r.id, name: r.name || '', host: r.host, map: r.map, phase: r.phase, mode: r.mode, botsEnabled: r.botsEnabled, players: r.players }; }

httpServer.listen(PORT, () => console.log('Tic Tac Arena server on ' + PORT));
