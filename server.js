// سرور آنلاین World War (Express + Socket.IO)
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });
app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();
const str = (v, n) => String(v ?? '').replace(/[<>]/g, '').trim().slice(0, n);
const obj = v => v && typeof v === 'object' && !Array.isArray(v);
const safeKey = k => typeof k === 'string' && k.length > 0 && k.length <= 80 && !['__proto__', 'constructor', 'prototype'].includes(k);
const DIFFICULTIES = ['easy', 'normal', 'hard', 'brutal'];

// فقط فیلدهای ابتدایی (رشتهٔ کوتاهِ بدون <>، عدد متناهی، بولین) از شبکه پذیرفته می‌شود؛
// آبجکت‌های تو‌در‌تو و محتوای HTML/اسکریپت دور ریخته می‌شوند.
function primitives(o, maxKeys = 40) {
  const out = {};
  for (const [k, v] of Object.entries(o).slice(0, maxKeys)) {
    if (!safeKey(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = str(v, 80);
    else if (v === null) out[k] = null;
  }
  return out;
}
const NUM_FIELDS = ['army', 'money', 'missiles', 'damage', 'relationScore', 'warStartedAt', 'peaceSince',
  'peaceOfferCooldownUntil', 'radioactiveUntil', 'pop', 'power', 'x', 'y', 'shipCd', 'planeCd'];
const BOOL_FIELDS = ['atWar', 'ally', 'peace', 'peaceOfferPending', 'battlePending'];
function sanitizeCountry(c) {
  if (!obj(c) || !safeKey(c.name) || /[<>]/.test(c.name)) return null;
  const out = { name: str(c.name, 80) };
  if (typeof c.owner === 'string' && safeKey(c.owner) && !/[<>]/.test(c.owner)) out.owner = str(c.owner, 80);
  for (const k of NUM_FIELDS) if (Number.isFinite(Number(c[k]))) out[k] = Math.max(-1e9, Math.min(1e9, Number(c[k])));
  for (const k of BOOL_FIELDS) if (typeof c[k] === 'boolean') out[k] = c[k];
  if (c.occupied === null) out.occupied = null;
  else if (obj(c.occupied)) out.occupied = primitives(c.occupied, 12);
  if (Array.isArray(c.holds)) out.holds = c.holds.filter(obj).slice(0, 10).map(h => primitives(h, 12));
  return out;
}
function sanitizeBuildings(input) {
  const out = {};
  for (const [k, v] of Object.entries(obj(input) ? input : {}).slice(0, 150)) {
    if (!safeKey(k) || /[<>]/.test(k) || !Array.isArray(v)) continue;
    out[k] = v.filter(b => obj(b) && typeof b.type === 'string').slice(0, 200).map(b => primitives(b, 30));
  }
  return out;
}
function sanitizeRadZones(input) {
  if (!Array.isArray(input)) return undefined;
  return input.filter(z => obj(z) && Array.isArray(z.pieces)).slice(0, 20).map(z => ({
    id: typeof z.id === 'number' ? z.id : str(z.id, 40),
    x: Number(z.x) || 0, y: Number(z.y) || 0, r: Math.max(0, Number(z.r) || 0),
    left: Math.max(0, Math.min(600000, Number(z.left) || 0)),
    pieces: z.pieces.filter(obj).slice(0, 50).map(q => primitives(q, 12)),
  }));
}

function newCode() {
  let code;
  do code = Math.random().toString(36).slice(2, 8).toUpperCase(); while (rooms.has(code) || code.length < 6);
  return code;
}
const publicPlayers = room => room.players.map(({ id, name, country, ready }) => ({ id, name, country, ready }));
const view = (room, id) => ({
  roomId: room.id, playerId: id, players: publicPlayers(room), maxPlayers: room.maxPlayers,
  isHost: room.host === id, started: room.started, difficulty: room.difficulty || 'normal',
});
const broadcastRoom = room => room.players.forEach(p => io.to(p.id).emit('room-update', view(room, p.id)));
const fail = (socket, message, extra) => socket.emit('room-error', { message, ...extra });
const touch = room => { room.lastActivity = Date.now(); room.emptySince = null; };

// اتاق خالی مدتی نگه داشته می‌شود تا بازیکن بعد از قطع اتصال یا رفرش بتواند برگردد؛
// اتاق رهاشده بعد از مهلتش پاک می‌شود تا حافظهٔ سرور پر نشود.
setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    const anyConnected = room.players.some(p => io.sockets.sockets.has(p.id));
    if (!anyConnected && !room.emptySince) room.emptySince = now;
    if ((room.emptySince && now - room.emptySince > 10 * 60 * 1000) || now - room.lastActivity > 6 * 60 * 60 * 1000)
      rooms.delete(id);
  }
}, 60 * 1000).unref();

function leave(socket) {
  const room = rooms.get(socket.data.roomId);
  socket.data.roomId = null;
  if (!room) return;
  socket.leave(room.id);
  // در بازی شروع‌شده، صندلی بازیکن خارج‌شده می‌ماند تا AI کشورش را کنترل نکند و خودش بتواند برگردد
  if (!room.started) room.players = room.players.filter(p => p.id !== socket.id);
  const connected = room.players.filter(p => p.id !== socket.id && io.sockets.sockets.has(p.id));
  if (!connected.length) { room.emptySince = Date.now(); return; }
  if (room.host === socket.id) room.host = connected[0].id; // انتقال میزبانی (AI روی میزبان اجرا می‌شود)
  broadcastRoom(room);
}

io.on('connection', socket => {
  const on = (event, handler) => socket.on(event, data => {
    try { handler(obj(data) ? data : {}); } catch (e) { console.error(event, e); }
  });
  const myRoom = d => {
    const room = rooms.get(socket.data.roomId);
    return room && room.id === d.roomId ? room : null;
  };

  on('create-room', d => {
    const country = str(d.country, 80);
    if (!country) return fail(socket, 'کشور را انتخاب کن.');
    leave(socket);
    const room = { id: newCode(), host: socket.id, started: false, difficulty: 'normal',
      countries: new Map(), buildings: {}, rad: null, lastActivity: Date.now(), emptySince: null,
      maxPlayers: Math.max(2, Math.min(8, Number(d.maxPlayers) || 3)),
      players: [{ id: socket.id, name: str(d.name, 24) || 'بازیکن', country, ready: false }] };
    rooms.set(room.id, room);
    socket.join(room.id); socket.data.roomId = room.id;
    socket.emit('room-created', view(room, socket.id));
  });

  on('join-room', d => {
    const room = rooms.get(str(d.roomId, 10).toUpperCase());
    const country = str(d.country, 80);
    if (!room) return fail(socket, 'اتاق پیدا نشد.');
    if (room.started) return fail(socket, 'بازی شروع شده است.');
    if (room.players.some(p => p.id === socket.id)) return fail(socket, 'از قبل در این اتاق هستی.');
    if (room.players.length >= room.maxPlayers) return fail(socket, 'اتاق پر است.');
    if (!country || room.players.some(p => p.country === country)) return fail(socket, 'این کشور گرفته شده؛ کشور دیگری انتخاب کن.');
    leave(socket);
    room.players.push({ id: socket.id, name: str(d.name, 24) || 'بازیکن', country, ready: false });
    touch(room);
    socket.join(room.id); socket.data.roomId = room.id;
    socket.emit('room-joined', view(room, socket.id));
    broadcastRoom(room);
  });

  // بازگشت بعد از قطع اتصال یا رفرش صفحه: صندلی با کشور بازیکن پیدا و به سوکت جدید وصل می‌شود.
  on('rejoin-room', d => {
    const room = rooms.get(str(d.roomId, 10).toUpperCase());
    const country = str(d.country, 80);
    if (!room || !country) return fail(socket, 'اتاق قبلی پیدا نشد.', { rejoin: true });
    let me = room.players.find(p => p.country === country);
    if (me && io.sockets.sockets.has(me.id) && me.id !== socket.id)
      return fail(socket, 'این کشور همین حالا در اتاق فعال است.', { rejoin: true });
    if (!me) {
      if (room.started) return fail(socket, 'بازی شروع شده و صندلی‌ای برای این کشور نیست.', { rejoin: true });
      if (room.players.length >= room.maxPlayers) return fail(socket, 'اتاق پر است.', { rejoin: true });
      me = { id: socket.id, name: str(d.name, 24) || 'بازیکن', country, ready: false };
      room.players.push(me);
    }
    if (socket.data.roomId && socket.data.roomId !== room.id) leave(socket);
    const oldId = me.id;
    me.id = socket.id;
    if (str(d.name, 24)) me.name = str(d.name, 24);
    if (room.host === oldId) room.host = socket.id;
    touch(room);
    socket.join(room.id); socket.data.roomId = room.id;
    socket.emit('room-rejoined', view(room, socket.id));
    broadcastRoom(room);
  });

  on('set-ready', d => {
    const room = myRoom(d);
    const me = room?.players.find(p => p.id === socket.id);
    if (!me || room.started) return;
    const country = str(d.country, 80);
    if (country && room.players.some(p => p !== me && p.country === country)) fail(socket, 'این کشور گرفته شده است.');
    else { if (country) me.country = country; me.ready = !!d.ready; }
    touch(room);
    broadcastRoom(room);
  });

  on('start-game', d => {
    const room = myRoom(d);
    if (!room || room.started) return;
    if (room.host !== socket.id) return fail(socket, 'فقط میزبان می‌تواند شروع کند.');
    if (room.players.length < 2) return fail(socket, 'حداقل ۲ بازیکن لازم است.');
    if (room.players.some(p => !p.ready)) return fail(socket, 'همهٔ بازیکنان باید آماده باشند.');
    room.started = true;
    room.difficulty = DIFFICULTIES.includes(d.difficulty) ? d.difficulty : 'normal';
    touch(room);
    io.to(room.id).emit('game-start', { roomId: room.id, players: publicPlayers(room), maxPlayers: room.players.length, difficulty: room.difficulty });
  });

  on('world-sync', d => {
    const room = myRoom(d);
    if (!room || !room.started) return;
    const now = Date.now();
    if (now - (socket.data.lastSyncAt || 0) < 200) return; // محدودیت نرخ همگام‌سازی
    socket.data.lastSyncAt = now;
    touch(room);
    const countries = (Array.isArray(d.countries) ? d.countries : []).slice(0, 150)
      .map(sanitizeCountry).filter(Boolean);
    countries.forEach(c => { if (room.countries.has(c.name) || room.countries.size < 200) room.countries.set(c.name, c); });
    const buildings = sanitizeBuildings(d.buildings);
    Object.assign(room.buildings, buildings);
    const radZones = sanitizeRadZones(d.radZones);
    if (radZones) room.rad = radZones.map(z => ({ ...z, until: Date.now() + z.left }));
    socket.to(room.id).emit('world-state', { roomId: room.id, countries, buildings, radZones });
  });

  on('world-request', d => {
    const room = myRoom(d);
    if (!room) return;
    socket.emit('world-state', { roomId: room.id, countries: [...room.countries.values()], buildings: room.buildings,
      radZones: room.rad?.map(z => ({ ...z, left: Math.max(0, z.until - Date.now()) })) });
  });

  socket.on('disconnect', () => leave(socket));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('World War server on port ' + PORT));
