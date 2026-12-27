// سرور آنلاین World War (Express + Socket.IO)
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 5e6 });
app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();
const str = (v, n) => String(v ?? '').replace(/[<>]/g, '').trim().slice(0, n);
const obj = v => v && typeof v === 'object' && !Array.isArray(v);
const safeKey = k => typeof k === 'string' && k.length <= 80 && !['__proto__', 'constructor', 'prototype'].includes(k);

function newCode() {
  let code;
  do code = Math.random().toString(36).slice(2, 8).toUpperCase(); while (rooms.has(code) || code.length < 6);
  return code;
}
const publicPlayers = room => room.players.map(({ id, name, country, ready }) => ({ id, name, country, ready }));
const view = (room, id) => ({ roomId: room.id, playerId: id, players: publicPlayers(room), maxPlayers: room.maxPlayers, isHost: room.host === id });
const broadcastRoom = room => room.players.forEach(p => io.to(p.id).emit('room-update', view(room, p.id)));
const fail = (socket, message) => socket.emit('room-error', { message });

function leave(socket) {
  const room = rooms.get(socket.data.roomId);
  socket.data.roomId = null;
  if (!room) return;
  socket.leave(room.id);
  // در بازی شروع‌شده، کشور بازیکن خارج‌شده در فهرست می‌ماند تا AI آن را کنترل نکند
  if (!room.started) room.players = room.players.filter(p => p.id !== socket.id);
  const connected = room.players.filter(p => p.id !== socket.id && io.sockets.sockets.has(p.id));
  if (!connected.length) return rooms.delete(room.id);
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
    const room = { id: newCode(), host: socket.id, started: false, countries: new Map(), buildings: {}, rad: null,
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
    socket.join(room.id); socket.data.roomId = room.id;
    socket.emit('room-joined', view(room, socket.id));
    broadcastRoom(room);
  });

  on('set-ready', d => {
    const room = myRoom(d);
    const me = room?.players.find(p => p.id === socket.id);
    if (!me || room.started) return;
    const country = str(d.country, 80);
    if (country && room.players.some(p => p !== me && p.country === country)) fail(socket, 'این کشور گرفته شده است.');
    else { if (country) me.country = country; me.ready = !!d.ready; }
    broadcastRoom(room);
  });

  on('start-game', d => {
    const room = myRoom(d);
    if (!room || room.started) return;
    if (room.host !== socket.id) return fail(socket, 'فقط میزبان می‌تواند شروع کند.');
    if (room.players.length < 2) return fail(socket, 'حداقل ۲ بازیکن لازم است.');
    if (room.players.some(p => !p.ready)) return fail(socket, 'همهٔ بازیکنان باید آماده باشند.');
    room.started = true;
    io.to(room.id).emit('game-start', { roomId: room.id, players: publicPlayers(room), maxPlayers: room.players.length, difficulty: str(d.difficulty, 12) });
  });

  on('world-sync', d => {
    const room = myRoom(d);
    if (!room || !room.started) return;
    const countries = (Array.isArray(d.countries) ? d.countries : []).slice(0, 400).filter(c => obj(c) && safeKey(c.name));
    countries.forEach(c => { if (room.countries.has(c.name) || room.countries.size < 400) room.countries.set(c.name, c); });
    const buildings = {};
    Object.entries(obj(d.buildings) ? d.buildings : {}).forEach(([k, v]) => {
      if (safeKey(k) && Array.isArray(v)) buildings[k] = room.buildings[k] = v.slice(0, 500);
    });
    const radZones = Array.isArray(d.radZones) ? d.radZones.slice(0, 20) : undefined;
    if (radZones) room.rad = radZones.map(z => ({ ...z, until: Date.now() + Math.max(0, Number(z.left) || 0) }));
    socket.to(room.id).emit('world-state', { roomId: room.id, countries, buildings, radZones });
  });

  on('world-request', d => {
    const room = myRoom(d);
    if (!room || !room.countries.size) return;
    socket.emit('world-state', { roomId: room.id, countries: [...room.countries.values()], buildings: room.buildings,
      radZones: room.rad?.map(z => ({ ...z, left: z.until - Date.now() })) });
  });

  socket.on('disconnect', () => leave(socket));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('World War server on port ' + PORT));
