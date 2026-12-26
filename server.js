// Bomb Tag 3D dedicated server: serves the game and runs every lobby's match itself.
// Needs only Node, no packages. Start with: node server.js
const http=require('http'),fs=require('fs'),path=require('path'),vm=require('vm'),crypto=require('crypto');
const PORT=process.env.PORT||3000,MAX_MESSAGE=16000,MAX_ROOMS=20,MAX_MEMBERS=16;
const page=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');

// ---------- running the game with no screen ----------
// The match rules are the game's own code; the 3D, sound and page parts are swapped for do-nothing stand-ins.
const script=new vm.Script(page.slice(page.lastIndexOf('<script>')+8,page.lastIndexOf('</script>')).replace('j<size;j++','j<0;j++'),{filename:'game.js'});
function nothing(){
  const kids={};
  return new Proxy(function(){},{get:(_,k)=>k===Symbol.toPrimitive?()=>0:(k in kids?kids[k]:(kids[k]=nothing())),set:(_,k,v)=>(kids[k]=v,true),construct:()=>nothing(),apply:()=>nothing()});
}
function startHost(code,channel){
  const elements={};
  const element=id=>elements[id]||(elements[id]={value:id==='bots'?'3':'',style:{},textContent:'',addEventListener(){},appendChild(){},blur(){},focus(){},getContext:()=>nothing(),dataset:{}});
  const canvas=()=>{const c=element('canvas'+Math.random()),x=nothing();c.getContext=()=>new Proxy(x,{get:(t,k)=>k==='createImageData'?(w,h)=>({data:new Uint8ClampedArray(w*h*4)}):k==='putImageData'?()=>{}:t[k]});return c};
  const three=nothing();three.Vector3=function(){};
  const self={peer:'server-bt-'+code.toLowerCase(),kind:'viewer',sameTab:true,presence:{}};
  const lobby={presence:async()=>{},onPeers(cb){cb({peers:[self],joined:[]})},join:async()=>channel,leave:async()=>{}};
  const window_={THREE:three,btServer:true,btDedicated:true,claude:{use:async()=>lobby}};
  const context={THREE:three,window:window_,console,performance,innerWidth:1,innerHeight:1,devicePixelRatio:1,
    document:{getElementById:element,querySelector:()=>element('q'),querySelectorAll:()=>[],createElement:canvas,addEventListener(){},body:{prepend(){}},hidden:false},
    localStorage:{getItem:()=>null,setItem(){}},addEventListener(){},matchMedia:()=>({matches:false}),setTimeout,requestAnimationFrame:()=>0};
  vm.createContext(context);script.runInContext(context);
  const run=code_=>vm.runInContext(code_,context);
  let timer=null,stopped=false,last=performance.now();
  setImmediate(async()=>{
    if(stopped)return;
    await run(`enterLobby(${JSON.stringify(code)},true)`);
    const tick=new vm.Script('update(tickDt);send(performance.now())');
    timer=setInterval(()=>{
      const now=performance.now();context.tickDt=Math.min(.1,(now-last)/1000);last=now;
      try{tick.runInContext(context)}catch(e){console.error('lobby',code,e)}
    },33);
  });
  return{stop(){stopped=true;clearInterval(timer)}};
}

// ---------- rooms: everyone in one sees everyone else's latest state ----------
const rooms=new Map();
const tellPeer=(to,room,from)=>to.send({t:'peer',room:room.name,id:from.id,data:from.data},true);
function setData(room,member,data){member.data=data;for(const other of room.members.values())if(other!==member)tellPeer(other,room,member)}
function addMember(room,member){
  room.members.set(member.id,member);
  for(const other of room.members.values())if(other!==member&&other.data)tellPeer(member,room,other);
}
function join(name,member){
  let room=rooms.get(name);
  if(!room){
    if(rooms.size>=MAX_ROOMS)return null;
    rooms.set(name,room={name,members:new Map(),host:null});
  }
  if(room.members.size>=MAX_MEMBERS)return null;
  addMember(room,member);
  if(name.startsWith('bt-')&&!room.host){
    // the server joins its own lobby as the host
    const me={peer:'server-'+name,kind:'viewer',sameTab:true,presence:{}};
    let listener=null;
    const everyone=()=>[me,...[...room.members.values()].filter(m=>m.id!==me.peer&&m.data).map(m=>({peer:m.id,kind:'viewer',sameTab:false,presence:m.data}))];
    let seen=new Set(),waiting=false;
    const tell=()=>{waiting=false;if(!listener)return;const all=everyone(),joined=all.filter(p=>!seen.has(p.peer));seen=new Set(all.map(p=>p.peer));listener({peers:all,joined})};
    const hostMember={id:me.peer,data:null,send(){if(!waiting){waiting=true;setImmediate(tell)}}};
    const channel={onPeers(cb){listener=cb;tell()},presence:async p=>{me.presence=p;setData(room,hostMember,JSON.parse(JSON.stringify(p)))},leave:async()=>{}};
    addMember(room,hostMember);
    try{room.host={member:hostMember,...startHost(name.slice(3).toUpperCase(),channel)}}catch(e){console.error('could not start lobby',name,e);room.members.delete(me.peer)}
  }
  return room;
}
function leave(name,member){
  const room=rooms.get(name);if(!room||!room.members.delete(member.id))return;
  for(const other of room.members.values())other.send({t:'gone',room:name,id:member.id});
  if(![...room.members.values()].some(m=>!room.host||m!==room.host.member)){if(room.host)room.host.stop();rooms.delete(name)}
}

// ---------- the web server, with just enough WebSocket ----------
const server=http.createServer((req,res)=>{
  const url=req.url.split('?')[0];
  if(url==='/'||url==='/index.html'){res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-cache'});res.end(page)}
  else if(url==='/health'){res.writeHead(200);res.end('ok')}
  else{res.writeHead(404);res.end('not found')}
});
function frame(opcode,payload){
  const n=payload.length,head=n<126?Buffer.from([128|opcode,n]):n<65536?Buffer.from([128|opcode,126,n>>8,n&255]):null;
  return head?Buffer.concat([head,payload]):null;
}
server.on('upgrade',(req,socket)=>{
  const key=req.headers['sec-websocket-key'];
  if(req.url!=='/ws'||!key)return socket.destroy();
  const accept=crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  socket.setNoDelay(true); // send small updates at once
  const joined=new Set();let buffer=Buffer.alloc(0),heard=Date.now(),parts=[];
  const member={id:crypto.randomBytes(8).toString('hex'),data:null,
    send(message,skippable){
      if(socket.destroyed||(skippable&&socket.writableLength>65536))return; // a slow connection misses old moves instead of lagging further behind
      const f=frame(1,Buffer.from(JSON.stringify(message)));if(f)socket.write(f);
    }};
  // each room keeps its own copy of what this player last said there
  const inRoom=new Map();
  function handle(text){
    let m;try{m=JSON.parse(text)}catch(e){return}
    if(!m||typeof m.room!=='string'||!/^(hub|bt-[a-z0-9]{4})$/.test(m.room))return;
    if(m.t==='join'&&!joined.has(m.room)){
      const self={id:member.id,data:null,send:member.send};
      if(join(m.room,self)){joined.add(m.room);inRoom.set(m.room,self)}
    }else if(m.t==='leave'&&joined.delete(m.room)){leave(m.room,inRoom.get(m.room));inRoom.delete(m.room)}
    else if(m.t==='set'&&joined.has(m.room)&&m.data&&typeof m.data==='object'&&!Array.isArray(m.data)){
      delete m.data.srv; // only the server is the server
      setData(rooms.get(m.room),inRoom.get(m.room),m.data);
    }
  }
  function close(){clearInterval(alive);for(const name of joined)leave(name,inRoom.get(name));joined.clear();socket.destroy()}
  const alive=setInterval(()=>{if(Date.now()-heard>30000)close();else if(!socket.destroyed)socket.write(frame(9,Buffer.alloc(0)))},10000);
  socket.on('data',chunk=>{
    heard=Date.now();buffer=Buffer.concat([buffer,chunk]);
    for(;;){
      if(buffer.length<2)return;
      const fin=buffer[0]&128,opcode=buffer[0]&15,masked=buffer[1]&128;let n=buffer[1]&127,at=2;
      if(n===126){if(buffer.length<4)return;n=buffer.readUInt16BE(2);at=4}
      if(n===127||n>MAX_MESSAGE||!masked)return close();
      if(buffer.length<at+4+n)return;
      const mask=buffer.subarray(at,at+4),payload=Buffer.from(buffer.subarray(at+4,at+4+n));
      for(let i=0;i<n;i++)payload[i]^=mask[i&3];
      buffer=buffer.subarray(at+4+n);
      if(opcode===8)return close();
      if(opcode===9){const f=frame(10,payload);if(f)socket.write(f);continue}
      if(opcode===10)continue;
      parts.push(payload);
      if(parts.reduce((a,p)=>a+p.length,0)>MAX_MESSAGE)return close();
      if(fin){const text=Buffer.concat(parts).toString();parts=[];try{handle(text)}catch(e){console.error(e)}}
    }
  });
  socket.on('error',close);socket.on('close',close);
  member.send({t:'hello',id:member.id});
});
server.listen(PORT,()=>console.log('Bomb Tag 3D server on port '+PORT));
