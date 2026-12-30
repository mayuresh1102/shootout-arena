import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import { getDatabase, ref, set, get, update, remove, onValue, onDisconnect, runTransaction } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-database.js";

/*
  1. Create a Firebase project and register a Web app.
  2. Enable Authentication > Sign-in method > Anonymous.
  3. Create a Realtime Database and copy its configuration below.
  4. Add your GitHub Pages domain to Authentication > Settings > Authorized domains.
*/
const firebaseConfig = {
  apiKey: "AIzaSyDlowcVhSKxpV-FM1hBaYyRiotQRo7LwKU",
  authDomain: "shootout-arena.firebaseapp.com",
  databaseURL: "https://shootout-arena-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "shootout-arena",
  storageBucket: "shootout-arena.firebasestorage.app",
  messagingSenderId: "386813633537",
  appId: "1:386813633537:web:b07542f1def0df4c7e4c00",
  measurementId: "G-8DPMMVLTEC"
};

const $ = (id) => document.getElementById(id);
const COLORS = ["#55e0d0", "#ff9c54", "#9e8bff", "#ff6685"];
const WORLD = { w: 960, h: 600 };
let app, auth, db, uid = null, roomCode = null, roomData = null, isHost = false;
let unsubscribeRoom = null, frameId = null, lastWrite = 0, lastHostTick = 0, presenceTimer = null;
let keys = {}, pointer = { x: 480, y: 300, down: false }, localBullets = new Set();
let lastShot = 0, touchOrigin = null, gameStartedAt = 0;
const canvas = $("arena"), ctx = canvas.getContext("2d");

function setConnection(ok, message) {
  $("connectionDot").style.background = ok ? "#55e0d0" : "#ff9c54";
  $("connectionText").textContent = message;
}
function showScreen(id) {
  ["homeScreen", "lobbyScreen", "gameScreen"].forEach(name => $(name).classList.toggle("hidden", name !== id));
}
function message(id, text) { $(id).textContent = text || ""; }
function configReady() {
  return firebaseConfig.apiKey !== "YOUR_API_KEY" &&
    firebaseConfig.databaseURL.indexOf("YOUR_DATABASE_NAME") === -1 &&
    firebaseConfig.projectId !== "YOUR_PROJECT_ID";
}
async function ensureAuth() {
  if (!configReady()) throw new Error("Add your Firebase web-app configuration in game.js first.");
  if (auth.currentUser) { uid = auth.currentUser.uid; return uid; }
  const credential = await signInAnonymously(auth);
  uid = credential.user.uid;
  return uid;
}
function cleanName(value) {
  return value.trim().replace(/[<>]/g, "").slice(0, 16) || "Player";
}
function makeCode() {
  return Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, "X");
}
function roomPath(code = roomCode) { return ref(db, "rooms/" + code); }
function playerPath(id = uid) { return ref(db, "rooms/" + roomCode + "/players/" + id); }
function getPlayerStart(index) {
  const spots = [{x:150,y:130},{x:810,y:130},{x:150,y:470},{x:810,y:470}];
  return spots[index % spots.length];
}
function playerEntries(data = roomData) { return Object.entries((data && data.players) || {}); }
function currentPlayer() { return roomData && roomData.players && roomData.players[uid]; }
function startPresenceHeartbeat() {
  if (presenceTimer) clearInterval(presenceTimer);
  const sendPresence = () => {
    if (roomCode && uid) update(playerPath(), { lastSeen: Date.now() }).catch(() => {});
  };
  sendPresence();
  presenceTimer = setInterval(sendPresence, 10000);
}
function stopPresenceHeartbeat() {
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = null;
}
let lobbyPruneTimer = null;
function startLobbyPruning() {
  if (lobbyPruneTimer) clearInterval(lobbyPruneTimer);
  const prune = async () => {
    if (!roomCode || !uid || !isHost || !roomData || roomData.status !== "lobby") return;
    try {
      await runTransaction(roomPath(), room => {
        if (!room || room.status !== "lobby" || room.host !== uid) return;
        room.players = room.players || {};
        const now = Date.now();
        Object.keys(room.players).forEach(id => {
          if (id === uid) { room.players[id].lastSeen = now; return; }
          const lastSeen = Number(room.players[id].lastSeen || 0);
          if (!lastSeen || now - lastSeen > 30000) delete room.players[id];
        });
        return room;
      });
    } catch (error) { console.warn("Automatic lobby cleanup failed:", error); }
  };
  prune();
  lobbyPruneTimer = setInterval(prune, 10000);
}
function stopLobbyPruning() {
  if (lobbyPruneTimer) clearInterval(lobbyPruneTimer);
  lobbyPruneTimer = null;
}

async function createRoom() {
  message("homeMessage", "");
  try {
    $("createBtn").disabled = true;
    await ensureAuth();
    const name = cleanName($("playerName").value);
    let code = makeCode();
    let existing = await get(roomPath(code));
    while (existing.exists()) { code = makeCode(); existing = await get(roomPath(code)); }
    roomCode = code;
    isHost = true;
    const spot = getPlayerStart(0);
    await set(roomPath(), {
      code, host: uid, status: "lobby", createdAt: Date.now(),
      players: { [uid]: { uid, name, color: COLORS[0], x: spot.x, y: spot.y, hp: 100, score: 0, alive: true, aim: 0, lastSeen: Date.now() } },
      bullets: {}
    });
    await onDisconnect(playerPath()).remove();
    startPresenceHeartbeat();
    startLobbyPruning();
    listenToRoom();
    showScreen("lobbyScreen");
  } catch (error) { message("homeMessage", error.message || "Could not create room."); }
  finally { $("createBtn").disabled = false; }
}
async function joinRoom() {
  message("homeMessage", "");
  const code = $("roomCodeInput").value.trim().toUpperCase();
  if (code.length !== 6) { message("homeMessage", "Enter the 6-character room code."); return; }
  try {
    $("joinBtn").disabled = true;
    await ensureAuth();
    roomCode = code;
    const snapshot = await get(roomPath());
    if (!snapshot.exists()) throw new Error("Room not found. Check the code and try again.");
    if (snapshot.val().status !== "lobby") throw new Error("This match has already started.");

    const tx = await runTransaction(roomPath(), current => {
      if (!current || current.status !== "lobby") return;
      current.players = current.players || {};
      const now = Date.now();

      // Remove players whose presence heartbeat has expired.
      Object.keys(current.players).forEach(id => {
        const player = current.players[id];
        if (!player.lastSeen || now - player.lastSeen > 45000) delete current.players[id];
      });

      // Transfer host role if the previous host has disconnected.
      if (!current.players[current.host]) current.host = uid;

      if (!current.players[uid]) {
        const entries = Object.values(current.players);
        if (entries.length >= 4) return;
        const index = entries.length;
        const spot = getPlayerStart(index);
        current.players[uid] = {
          uid, name: cleanName($("playerName").value),
          color: COLORS[index % COLORS.length],
          x: spot.x, y: spot.y, hp: 100, score: 0, alive: true, aim: 0,
          lastSeen: now
        };
      } else {
        current.players[uid].lastSeen = now;
      }
      return current;
    });

    const joinedRoom = tx.snapshot.val();
    if (!tx.committed || !joinedRoom || !joinedRoom.players || !joinedRoom.players[uid]) {
      throw new Error("This room currently has 4 active players. Ask someone to leave or try another room.");
    }
    isHost = joinedRoom.host === uid;
    await onDisconnect(playerPath()).remove();
    startPresenceHeartbeat();
    if (isHost) startLobbyPruning();
    listenToRoom();
    showScreen("lobbyScreen");
  } catch (error) {
    message("homeMessage", error.message || "Could not join room.");
  } finally {
    $("joinBtn").disabled = false;
  }
}
function listenToRoom() {
  if (unsubscribeRoom) unsubscribeRoom();
  unsubscribeRoom = onValue(roomPath(), snapshot => {
    if (!snapshot.exists()) {
      roomData = null;
      stopGameLoop();
      showScreen("homeScreen");
      message("homeMessage", "The room was closed.");
      return;
    }
    roomData = snapshot.val();
    isHost = roomData.host === uid;
    $("copyCodeBtn").textContent = roomCode + " ⧉";
    $("gameRoomCode").textContent = roomCode;
    renderLobby();
    renderScoreboard();
    if (roomData.status === "playing" || roomData.status === "finished") {
      showScreen("gameScreen");
      if (roomData.status === "playing") { stopLobbyPruning(); startGameLoop(); }
      else { stopLobbyPruning(); showWinner(roomData.winner); }
    } else {
      if (isHost) startLobbyPruning();
      stopGameLoop();
      $("gameOverlay").classList.add("hidden");
      showScreen("lobbyScreen");
    }
  }, error => message("lobbyMessage", "Connection error: " + error.message));
}
function renderLobby() {
  if (!roomData) return;
  const entries = playerEntries();
  $("playerCount").textContent = entries.length + " / 4";
  $("lobbyPlayers").innerHTML = "";
  entries.forEach(([id, p]) => {
    const row = document.createElement("div");
    row.className = "player-row";
    const avatar = document.createElement("div");
    avatar.className = "avatar"; avatar.style.background = p.color || COLORS[0];
    avatar.textContent = (p.name || "P").slice(0, 1).toUpperCase();
    const info = document.createElement("div"); info.className = "player-info";
    const name = document.createElement("strong"); name.textContent = p.name || "Player";
    const sub = document.createElement("small"); sub.textContent = id === uid ? "You" : "Ready to play";
    info.append(name, sub);
    const tag = document.createElement("span"); tag.className = "host-tag";
    tag.textContent = id === roomData.host ? "HOST" : "";
    row.append(avatar, info, tag); $("lobbyPlayers").append(row);
  });
  $("startBtn").classList.toggle("hidden", !isHost);
  $("startBtn").disabled = entries.length < 2;
  message("lobbyMessage", isHost ? (entries.length < 2 ? "Waiting for at least one more player…" : "Your crew is ready. Start the match!") : "Waiting for the host to start the match…");
}
async function startMatch() {
  if (!isHost || playerEntries().length < 2) return;
  const players = {};
  playerEntries().forEach(([id, p], i) => {
    const spot = getPlayerStart(i);
    players[id] = { ...p, x: spot.x, y: spot.y, hp: 100, score: 0, alive: true, aim: 0 };
  });
  await update(roomPath(), { status: "playing", players, bullets: {}, winner: null, startedAt: Date.now() });
}
async function leaveRoom() {
  stopGameLoop();
  if (unsubscribeRoom) { unsubscribeRoom(); unsubscribeRoom = null; }
  stopPresenceHeartbeat();
  stopLobbyPruning();
  if (roomCode && uid) {
    if (isHost) await remove(roomPath());
    else await remove(playerPath());
  }
  roomCode = null; roomData = null; isHost = false;
  showScreen("homeScreen");
}
function renderScoreboard() {
  if (!roomData) return;
  $("scoreboardPlayers").innerHTML = "";
  playerEntries().sort((a,b) => (b[1].score || 0) - (a[1].score || 0)).forEach(([id,p]) => {
    const row = document.createElement("div"); row.className = "score-row";
    const name = document.createElement("strong"); name.textContent = (p.name || "Player") + (id === uid ? " (YOU)" : "");
    const score = document.createElement("span"); score.textContent = (p.hp || 0) + " HP · " + (p.score || 0) + " PTS";
    const track = document.createElement("div"); track.className = "hp-track";
    const fill = document.createElement("div"); fill.className = "hp-fill";
    fill.style.width = Math.max(0, p.hp || 0) + "%"; fill.style.background = p.color || COLORS[0];
    track.append(fill); row.append(name, score, track); $("scoreboardPlayers").append(row);
  });
}
function showWinner(winnerId) {
  stopGameLoop();
  const winner = roomData && roomData.players && roomData.players[winnerId];
  $("winnerText").textContent = winnerId === uid ? "VICTORY!" : (winner ? winner.name + " WINS!" : "MATCH OVER");
  $("winnerSubtext").textContent = winner ? (winnerId === uid ? "You are the champion of this arena." : "Better luck next time. Rematch soon?") : "The match has ended.";
  $("gameOverlay").classList.remove("hidden");
}
function startGameLoop() {
  if (frameId) return;
  gameStartedAt = Date.now();
  frameId = requestAnimationFrame(gameLoop);
}
function stopGameLoop() {
  if (frameId) cancelAnimationFrame(frameId);
  frameId = null;
}
function gameLoop(now) {
  frameId = requestAnimationFrame(gameLoop);
  if (!roomData || roomData.status !== "playing") return;
  moveLocalPlayer(now);
  if (isHost && now - lastHostTick > 55) { lastHostTick = now; hostSimulation(); }
  drawArena();
}
function moveLocalPlayer(now) {
  const p = currentPlayer();
  if (!p || !p.alive) return;
  let dx = (keys.d || keys.ArrowRight ? 1 : 0) - (keys.a || keys.ArrowLeft ? 1 : 0);
  let dy = (keys.s || keys.ArrowDown ? 1 : 0) - (keys.w || keys.ArrowUp ? 1 : 0);
  if (touchOrigin) { dx += touchOrigin.dx; dy += touchOrigin.dy; }
  const length = Math.hypot(dx,dy) || 1;
  dx /= length; dy /= length;
  const x = Math.max(24, Math.min(WORLD.w - 24, p.x + dx * 3.1));
  const y = Math.max(24, Math.min(WORLD.h - 24, p.y + dy * 3.1));
  const aim = Math.atan2(pointer.y - p.y, pointer.x - p.x);
  if (now - lastWrite > 65 && (Math.abs(x-p.x) > .1 || Math.abs(y-p.y) > .1 || Math.abs(aim-(p.aim||0)) > .03)) {
    lastWrite = now;
    update(playerPath(), { x, y, aim }).catch(() => {});
  }
  if (pointer.down && now - lastShot > 280) shoot(p, aim, now);
}
function shoot(p, aim, now) {
  lastShot = now;
  const id = uid + "_" + now.toString(36) + "_" + Math.random().toString(36).slice(2,5);
  const bullet = { owner: uid, x: p.x + Math.cos(aim)*22, y: p.y + Math.sin(aim)*22, vx: Math.cos(aim)*8, vy: Math.sin(aim)*8, createdAt: Date.now() };
  localBullets.add(id);
  set(ref(db, "rooms/" + roomCode + "/bullets/" + id), bullet).catch(() => {});
}
async function hostSimulation() {
  if (!roomCode) return;
  await runTransaction(roomPath(), room => {
    if (!room || room.status !== "playing") return;
    room.players = room.players || {}; room.bullets = room.bullets || {};
    const bullets = room.bullets;
    Object.keys(bullets).forEach(id => {
      const b = bullets[id];
      b.x += b.vx; b.y += b.vy;
      if (b.x < 0 || b.x > WORLD.w || b.y < 0 || b.y > WORLD.h || Date.now() - b.createdAt > 2200) { delete bullets[id]; return; }
      for (const [targetId, target] of Object.entries(room.players)) {
        if (targetId === b.owner || !target.alive || target.hp <= 0) continue;
        if (Math.hypot(target.x - b.x, target.y - b.y) < 22) {
          target.hp = Math.max(0, target.hp - 25);
          delete bullets[id];
          if (target.hp <= 0) {
            target.alive = false;
            if (room.players[b.owner]) room.players[b.owner].score = (room.players[b.owner].score || 0) + 1;
          }
          break;
        }
      }
    });
    const alive = Object.entries(room.players).filter(([,p]) => p.alive && p.hp > 0);
    if (alive.length <= 1 && Object.keys(room.players).length >= 2) {
      room.status = "finished";
      room.winner = alive.length ? alive[0][0] : null;
    }
    return room;
  });
}
function drawArena() {
  ctx.clearRect(0,0,WORLD.w,WORLD.h);
  ctx.fillStyle = "#0b1422"; ctx.fillRect(0,0,WORLD.w,WORLD.h);
  ctx.strokeStyle = "#1b2b40"; ctx.lineWidth = 1;
  for (let x=0;x<=WORLD.w;x+=40) { ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,WORLD.h);ctx.stroke(); }
  for (let y=0;y<=WORLD.h;y+=40) { ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(WORLD.w,y);ctx.stroke(); }
  ctx.strokeStyle = "#31445e"; ctx.lineWidth = 4; ctx.strokeRect(2,2,WORLD.w-4,WORLD.h-4);
  if (!roomData) return;
  Object.entries(roomData.bullets || {}).forEach(([id,b]) => {
    ctx.beginPath();ctx.fillStyle="#ffe18b";ctx.shadowColor="#ffb454";ctx.shadowBlur=12;ctx.arc(b.x,b.y,5,0,Math.PI*2);ctx.fill();ctx.shadowBlur=0;
  });
  playerEntries().forEach(([id,p]) => {
    if (!p.alive || p.hp <= 0) { ctx.globalAlpha=.25; }
    ctx.save();ctx.translate(p.x,p.y);ctx.rotate(p.aim || 0);
    ctx.fillStyle=p.color || COLORS[0];ctx.fillRect(2,-5,27,10);
    ctx.restore();
    ctx.globalAlpha=1;
    ctx.beginPath();ctx.fillStyle=p.color || COLORS[0];ctx.arc(p.x,p.y,15,0,Math.PI*2);ctx.fill();
    ctx.lineWidth=id===uid?4:2;ctx.strokeStyle=id===uid?"#ffffff":"#07101c";ctx.stroke();
    ctx.fillStyle="#07101c";ctx.font="bold 11px system-ui";ctx.textAlign="center";ctx.fillText((p.name||"P").slice(0,9),p.x,p.y-25);
    ctx.fillStyle="#263247";ctx.fillRect(p.x-17,p.y+21,34,4);
    ctx.fillStyle="#55e0d0";ctx.fillRect(p.x-17,p.y+21,34*Math.max(0,p.hp||0)/100,4);
  });
}
function canvasPoint(event) {
  const rect = canvas.getBoundingClientRect();
  return { x:(event.clientX-rect.left)*WORLD.w/rect.width, y:(event.clientY-rect.top)*WORLD.h/rect.height };
}
window.addEventListener("keydown", e => { const key=e.key.length===1?e.key.toLowerCase():e.key; if(["ArrowUp","ArrowDown","ArrowLeft","ArrowRight"," "].includes(key)) e.preventDefault(); keys[key]=true; });
window.addEventListener("keyup", e => { const key=e.key.length===1?e.key.toLowerCase():e.key; keys[key]=false; });
canvas.addEventListener("pointermove", e => { pointer=canvasPoint(e); if(touchOrigin){const dx=(e.clientX-touchOrigin.startX)/70,dy=(e.clientY-touchOrigin.startY)/70;touchOrigin.dx=Math.max(-1,Math.min(1,dx));touchOrigin.dy=Math.max(-1,Math.min(1,dy));} });
canvas.addEventListener("pointerdown", e => { canvas.setPointerCapture(e.pointerId); pointer=canvasPoint(e); pointer.down=true; if(e.pointerType==="touch") touchOrigin={startX:e.clientX,startY:e.clientY,dx:0,dy:0}; });
canvas.addEventListener("pointerup", () => { pointer.down=false; touchOrigin=null; });
canvas.addEventListener("pointercancel", () => { pointer.down=false; touchOrigin=null; });
$("createBtn").addEventListener("click", createRoom);
$("joinBtn").addEventListener("click", joinRoom);
$("roomCodeInput").addEventListener("input", e => e.target.value=e.target.value.toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,6));
$("copyCodeBtn").addEventListener("click", async () => { try { await navigator.clipboard.writeText(roomCode); message("lobbyMessage","Room code copied!"); } catch { message("lobbyMessage","Room code: "+roomCode); } });
$("startBtn").addEventListener("click", startMatch);
$("leaveLobbyBtn").addEventListener("click", leaveRoom);
$("leaveGameBtn").addEventListener("click", leaveRoom);
$("backLobbyBtn").addEventListener("click", async () => {
  if (!isHost) { message("gameMessage","Only the host can start a new lobby."); return; }
  const players={}; playerEntries().forEach(([id,p],i)=>{const s=getPlayerStart(i);players[id]={...p,x:s.x,y:s.y,hp:100,score:0,alive:true};});
  await update(roomPath(),{status:"lobby",players,bullets:{},winner:null});
});
$("playerName").value = localStorage.getItem("shootoutName") || "";
$("playerName").addEventListener("change", e => localStorage.setItem("shootoutName",cleanName(e.target.value)));
try {
  if (!configReady()) setConnection(false,"Firebase setup required");
  else {
    app=initializeApp(firebaseConfig);auth=getAuth(app);db=getDatabase(app);
    onAuthStateChanged(auth,user=>{if(user){uid=user.uid;setConnection(true,"Connected to multiplayer");}else setConnection(false,"Connecting…");});
    setConnection(true,"Firebase ready");
  }
} catch(error) { setConnection(false,"Firebase configuration error"); console.error(error); }
window.addEventListener("beforeunload", () => { if(unsubscribeRoom) unsubscribeRoom(); stopGameLoop(); });
