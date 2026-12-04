const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }, maxHttpBufferSize: 1e6 });
const rooms = new Map();
const MAX_PLAYERS = 3;

app.use(express.static(__dirname + '/public'));
app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size }));

function code(){
  const chars='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out='';
  for(let i=0;i<6;i++) out+=chars[crypto.randomInt(chars.length)];
  return out;
}
function roomView(room, viewerId){
  return { roomId:room.id, isHost:room.hostId===viewerId, players:room.players.map(p=>({id:p.id,name:p.name,country:p.country,ready:p.ready})) };
}
function emitRoom(room){
  for(const p of room.players) io.to(p.id).emit('room-update',roomView(room,p.id));
}
function sendError(socket,message){socket.emit('room-error',{message});}
function leaveRoom(socket){
  for(const [id,room] of rooms){
    const index=room.players.findIndex(p=>p.id===socket.id);
    if(index<0)continue;
    room.players.splice(index,1);
    if(room.players.length===0){rooms.delete(id);return;}
    if(room.hostId===socket.id)room.hostId=room.players[0].id;
    room.started=false;
    room.players.forEach(p=>p.ready=false);
    emitRoom(room);
    return;
  }
}

io.on('connection', socket=>{
  socket.on('create-room',data=>{
    leaveRoom(socket);
    let id; do{id=code();}while(rooms.has(id));
    const room={id,hostId:socket.id,started:false,players:[{id:socket.id,name:String(data?.name||'میزبان').slice(0,24),country:String(data?.country||''),ready:false}]};
    rooms.set(id,room);
    socket.emit('room-created',{...roomView(room,socket.id),playerId:socket.id});
    emitRoom(room);
  });

  socket.on('join-room',data=>{
    leaveRoom(socket);
    const id=String(data?.roomId||'').trim().toUpperCase();
    const room=rooms.get(id);
    if(!room)return sendError(socket,'اتاقی با این کد پیدا نشد.');
    if(room.started)return sendError(socket,'این بازی قبلاً شروع شده است.');
    if(room.players.length>=MAX_PLAYERS)return sendError(socket,'ظرفیت اتاق تکمیل است.');
    const country=String(data?.country||'');
    if(room.players.some(p=>p.country===country))return sendError(socket,'این کشور را بازیکن دیگری انتخاب کرده است.');
    room.players.push({id:socket.id,name:String(data?.name||'بازیکن').slice(0,24),country,ready:false});
    socket.emit('room-joined',{...roomView(room,socket.id),playerId:socket.id});
    emitRoom(room);
  });

  socket.on('set-ready',data=>{
    const room=rooms.get(String(data?.roomId||'').toUpperCase());
    if(!room||room.started)return sendError(socket,'اتاق معتبر نیست یا بازی شروع شده است.');
    const player=room.players.find(p=>p.id===socket.id);
    if(!player)return sendError(socket,'عضویت در این اتاق پیدا نشد.');
    const country=String(data?.country||'');
    if(room.players.some(p=>p.id!==socket.id&&p.country===country))return sendError(socket,'این کشور قبلاً انتخاب شده است.');
    player.country=country;
    player.ready=!!data?.ready;
    emitRoom(room);
  });

  socket.on('start-game',data=>{
    const id=String(data?.roomId||'').toUpperCase();
    const room=rooms.get(id);
    if(!room||room.hostId!==socket.id)return sendError(socket,'فقط میزبان اتاق می‌تواند بازی را شروع کند.');
    if(room.players.length!==MAX_PLAYERS)return sendError(socket,'برای شروع دقیقاً سه بازیکن باید وارد اتاق شوند.');
    if(room.players.some(p=>!p.ready||!p.country))return sendError(socket,'هر سه بازیکن باید کشور انتخاب کنند و آماده شوند.');
    if(new Set(room.players.map(p=>p.country)).size!==MAX_PLAYERS)return sendError(socket,'کشورهای انتخابی باید متفاوت باشند.');
    room.started=true;
    io.to(room.players.map(p=>p.id)).emit('game-start',{roomId:id,difficulty:String(data?.difficulty||'normal'),players:room.players.map(p=>({id:p.id,name:p.name,country:p.country}))});
  });

  socket.on('disconnect',()=>leaveRoom(socket));
});

const port=Number(process.env.PORT)||3000;
server.listen(port,'0.0.0.0',()=>console.log(`World Conquest online lobby listening on http://localhost:${port}`));
