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
  return { roomId:room.id, maxPlayers:room.maxPlayers, isHost:room.hostId===viewerId, players:room.players.map(p=>({id:p.id,name:p.name,country:p.country,ready:p.ready})) };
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
    socket.leave(id);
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
    const requestedMax=Number(data?.maxPlayers);
    const maxPlayers=requestedMax===2?2:3;
    const room={id,hostId:socket.id,maxPlayers,started:false,world:{countries:[],buildings:{}},players:[{id:socket.id,name:String(data?.name||'میزبان').slice(0,24),country:String(data?.country||''),ready:false}]};
    rooms.set(id,room);
    socket.join(id);
    socket.emit('room-created',{...roomView(room,socket.id),playerId:socket.id});
    emitRoom(room);
  });

  socket.on('join-room',data=>{
    leaveRoom(socket);
    const id=String(data?.roomId||'').trim().toUpperCase();
    const room=rooms.get(id);
    if(!room)return sendError(socket,'اتاقی با این کد پیدا نشد.');
    if(room.started)return sendError(socket,'این بازی قبلاً شروع شده است.');
    if(room.players.length>=room.maxPlayers)return sendError(socket,`ظرفیت این اتاق ${room.maxPlayers} نفر است و تکمیل شده است.`);
    const country=String(data?.country||'');
    if(room.players.some(p=>p.country===country))return sendError(socket,'این کشور را بازیکن دیگری انتخاب کرده است.');
    room.players.push({id:socket.id,name:String(data?.name||'بازیکن').slice(0,24),country,ready:false});
    socket.join(id);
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
    if(room.started)return sendError(socket,'این بازی قبلاً شروع شده است.');

    // میزبان می‌تواند اتاقی با ظرفیت ۳ نفر بسازد اما با ۲ بازیکن شروع کند.
    const requestedPlayers=Number(data?.maxPlayers);
    const playersToStart=(requestedPlayers===2||requestedPlayers===3)?requestedPlayers:room.maxPlayers;
    if(playersToStart>room.maxPlayers)return sendError(socket,`ظرفیت این اتاق ${room.maxPlayers} نفر است؛ امکان شروع ${playersToStart} نفره وجود ندارد.`);
    if(room.players.length!==playersToStart){
      return sendError(socket,room.players.length>playersToStart
        ? `در اتاق ${room.players.length} بازیکن حضور دارند؛ برای شروع ${playersToStart} نفره باید تعداد بازیکنان همین مقدار باشد.`
        : `برای شروع ${playersToStart} نفره، هنوز ${playersToStart-room.players.length} بازیکن دیگر باید وارد اتاق شود.`);
    }
    if(room.players.some(p=>!p.ready||!p.country))return sendError(socket,'همه بازیکنان باید کشور انتخاب کنند و آماده شوند.');
    if(new Set(room.players.map(p=>p.country)).size!==playersToStart)return sendError(socket,'کشورهای انتخابی باید متفاوت باشند.');
    room.started=true;
    room.maxPlayers=playersToStart;
    io.to(id).emit('game-start',{roomId:id,difficulty:String(data?.difficulty||'normal'),maxPlayers:playersToStart,players:room.players.map(p=>({id:p.id,name:p.name,country:p.country}))});
  });

  // Shared world state: country ownership, armies, diplomacy and buildings.
  // Player-specific resources remain on each client and are never copied here.
  socket.on('world-sync', data=>{
    const id=String(data?.roomId||'').toUpperCase();
    const room=rooms.get(id);
    if(!room||!room.started||!room.players.some(p=>p.id===socket.id)) return;
    const countries=Array.isArray(data?.countries)?data.countries.slice(0,300):[];
    for(const incoming of countries){
      if(!incoming||typeof incoming.name!=='string') continue;
      const safe={...incoming};
      delete safe.isPlayer;
      const index=room.world.countries.findIndex(c=>c.name===safe.name);
      if(index<0) room.world.countries.push(safe); else room.world.countries[index]=safe;
    }
    if(data?.buildings&&typeof data.buildings==='object'){
      for(const [name,list] of Object.entries(data.buildings)){
        if(typeof name==='string'&&Array.isArray(list)) room.world.buildings[name]=list.slice(0,100);
      }
    }
    const packet={roomId:id,countries:room.world.countries,buildings:room.world.buildings,by:socket.id};
    socket.to(id).emit('world-state',packet);
  });
  socket.on('world-request', data=>{
    const id=String(data?.roomId||'').toUpperCase();
    const room=rooms.get(id);
    if(room?.started&&room.players.some(p=>p.id===socket.id)) socket.emit('world-state',{roomId:id,...room.world,by:null});
  });

  socket.on('disconnect',()=>leaveRoom(socket));
});

const port=Number(process.env.PORT)||3000;
server.listen(port,'0.0.0.0',()=>console.log(`World Conquest online lobby listening on http://localhost:${port}`));
