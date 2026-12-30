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
let firebaseConnected = false, authReady = false, startupAuthPromise = null;
let authConnectionError = null, databaseConnectionError = null;
let unsubscribeRoom = null, frameId = null, lastWrite = 0, lastHostTick = 0, presenceTimer = null;
let hostSimulationBusy = false;
const MAX_PLAYERS = 4;
const PRESENCE_INTERVAL_MS = 15000;
const PLAYER_TIMEOUT_MS = 90000;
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
function readableError(error, action = "connect") {
  const code = String((error && error.code) || "").toLowerCase();
  const raw = String((error && error.message) || error || "Unknown error");
  if (code.includes("invalid-api-key") || raw.toLowerCase().includes("api-key-not-valid"))
    return "Firebase API key is invalid. Copy the Web API key from Firebase Project settings → General → Your apps.";
  if (code.includes("unauthorized-domain") || raw.toLowerCase().includes("unauthorized domain"))
    return "This website domain is not authorized. Add mayuresh1102.github.io in Firebase Authentication → Settings → Authorized domains.";
  if (code.includes("operation-not-allowed") || raw.toLowerCase().includes("operation-not-allowed"))
    return "Anonymous sign-in is disabled. Enable it in Firebase Authentication → Sign-in method.";
  if (code.includes("permission-denied") || raw.toLowerCase().includes("permission_denied") || raw.toLowerCase().includes("permission denied"))
    return "Firebase denied this action. Check Realtime Database rules and confirm Anonymous Authentication is enabled.";
  if (code.includes("network-request-failed") || raw.toLowerCase().includes("network error"))
    return "Network connection failed. Check your internet connection and refresh the game.";
  if (code.includes("too-many-requests"))
    return "Firebase temporarily blocked repeated sign-in attempts. Wait a little, then refresh and try again.";
  if (raw.toLowerCase().includes("disconnected"))
    return "Connection to Firebase was lost. Check your internet connection and rejoin the room.";
  return raw || (action === "join" ? "Could not join the room." : "Could not connect to Firebase.");
}
function configReady() {
  return firebaseConfig.apiKey !== "YOUR_API_KEY" &&
    firebaseConfig.databaseURL.indexOf("YOUR_DATABASE_NAME") === -1 &&
    firebaseConfig.projectId !== "YOUR_PROJECT_ID";
}
async function ensureAuth() {
  if (!configReady()) throw new Error("Add your Firebase web-app configuration in game.js first.");
  if (auth.currentUser) { uid = auth.currentUser.uid; authReady = true; return uid; }
  if (startupAuthPromise) await startupAuthPromise;
  if (auth.currentUser) { uid = auth.currentUser.uid; authReady = true; return uid; }
  const credential = await signInAnonymously(auth);
  uid = credential.user.uid;
  authReady = true;
  updateConnectionStatus();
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
function playerEntries(data = roomData) {
  return Object.entries((data && data.players) || {}).filter(([id, player]) =>
    player && typeof player === "object" && player.uid === id
  );
}
function currentPlayer() { return roomData && roomData.players && roomData.players[uid]; }
async function touchOwnPresence() {
  if (!roomCode || !uid || !db) return false;
  try {
    const result = await runTransaction(playerPath(), player => {
      // Never recreate a player removed by timeout or an explicit leave.
      if (!player || player.uid !== uid) return;
      player.lastSeen = Date.now();
      return player;
    }, { applyLocally: false });
    return result.committed;
  } catch (error) {
    console.warn("Presence update failed:", error);
    return false;
  }
}
function startPresenceHeartbeat() {
  if (presenceTimer) clearInterval(presenceTimer);
  touchOwnPresence();
  presenceTimer = setInterval(touchOwnPresence, PRESENCE_INTERVAL_MS);
}
function stopPresenceHeartbeat() {
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = null;
}
let lobbyPruneTimer = null;
function startLobbyPruning() {
  // Keep one timer. The room listener fires on every database write; resetting
  // this timer there used to launch a fresh transaction on every room update.
  if (lobbyPruneTimer || !roomCode || !uid || !isHost) return;
  const code = roomCode;
  const prune = async () => {
    if (roomCode !== code || !uid || !isHost) return;
    try {
      await runTransaction(roomPath(code), room => {
        if (!room || room.status !== "lobby" || room.host !== uid) return;
        const players = room.players || {};
        const now = Date.now();
        let changed = false;
        Object.keys(players).forEach(id => {
          const player = players[id];
          const lastSeen = Number(player && player.lastSeen);
          const malformed = !player || typeof player !== "object" || player.uid !== id;
          const expired = !Number.isFinite(lastSeen) || lastSeen <= 0 || now - lastSeen > PLAYER_TIMEOUT_MS;
          if (malformed || expired) { delete players[id]; changed = true; }
        });
        if (!players[room.host]) {
          const nextHost = Object.keys(players).sort((a, b) =>
            Number(players[b].lastSeen || 0) - Number(players[a].lastSeen || 0) || a.localeCompare(b)
          )[0];
          if (!nextHost) return null;
          room.host = nextHost;
          changed = true;
        }
        if (!changed) return;
        room.players = players;
        return room;
      }, { applyLocally: false });
    } catch (error) { console.warn("Automatic lobby cleanup failed:", error); }
  };
  prune();
  lobbyPruneTimer = setInterval(prune, 15000);
}
function stopLobbyPruning() {
  if (lobbyPruneTimer) clearInterval(lobbyPruneTimer);
  lobbyPruneTimer = null;
}
async function recoverHostIfNeeded() {
  if (!roomCode || !uid || !roomData) return;
  if (roomData.host && roomData.players && roomData.players[roomData.host]) return;
  try {
    await runTransaction(roomPath(), room => {
      if (!room) return;
      const players = room.players || {};
      if (room.host && players[room.host]) return;
      const now = Date.now();
      const candidates = Object.entries(players).filter(([id, player]) => {
        const seen = Number(player && player.lastSeen);
        return player && player.uid === id && Number.isFinite(seen) &&
          seen > 0 && now - seen <= PLAYER_TIMEOUT_MS;
      }).sort((a, b) => Number(b[1].lastSeen) - Number(a[1].lastSeen) || a[0].localeCompare(b[0]));
      if (!candidates.length) return;
      room.host = candidates[0][0];
      return room;
    }, { applyLocally: false });
  } catch (error) { console.warn("Host recovery failed:", error); }
}
function stopLobbyPruning() {
  if (lobbyPruneTimer) clearInterval(lobbyPruneTimer);
  lobbyPruneTimer = null;
}

async function createRoom() {
  message("homeMessage", "");
  let reservedCode = null;
  try {
    $("createBtn").disabled = true;
    await ensureAuth();
    const now = Date.now();
    const spot = getPlayerStart(0);
    const room = {
      host: uid, status: "lobby", createdAt: now,
      players: { [uid]: {
        uid, name: cleanName($("playerName").value), color: COLORS[0],
        x: spot.x, y: spot.y, hp: 100, score: 0, alive: true, aim: 0, lastSeen: now
      } },
      bullets: {}
    };
    // Reserve the random code transactionally to prevent rare code collisions.
    for (let attempt = 0; attempt < 10 && !reservedCode; attempt++) {
      const candidate = makeCode();
      const result = await runTransaction(roomPath(candidate), current => {
        if (current) return;
        return { code: candidate, ...room };
      }, { applyLocally: false });
      if (result.committed) reservedCode = candidate;
    }
    if (!reservedCode) throw new Error("Could not reserve a unique room code. Please try again.");
    roomCode = reservedCode;
    isHost = true;
    await onDisconnect(playerPath()).remove();
    startPresenceHeartbeat();
    listenToRoom();
    showScreen("lobbyScreen");
    startLobbyPruning();
  } catch (error) {
    stopPresenceHeartbeat();
    stopLobbyPruning();
    if (reservedCode) remove(roomPath(reservedCode)).catch(() => {});
    roomCode = null; roomData = null; isHost = false;
    message("homeMessage", readableError(error, "create"));
  } finally { $("createBtn").disabled = false; }
}
async function joinRoom() {
  message("homeMessage", "");
  const code = $("roomCodeInput").value.trim().toUpperCase();
  if (code.length !== 6) { message("homeMessage", "Enter the 6-character room code."); return; }
  let joined = false;
  try {
    $("joinBtn").disabled = true;
    await ensureAuth();
    const beforeJoin = await get(roomPath(code));
    if (!beforeJoin.exists()) throw new Error("Room not found. Check the code and try again.");
    if (beforeJoin.val().status !== "lobby") throw new Error("This match has already started.");
    const name = cleanName($("playerName").value);
    const tx = await runTransaction(roomPath(code), current => {
      if (!current || current.status !== "lobby") return;
      current.players = current.players || {};
      const now = Date.now();
      Object.keys(current.players).forEach(id => {
        const player = current.players[id];
        const seen = Number(player && player.lastSeen);
        if (!player || typeof player !== "object" || player.uid !== id ||
            !Number.isFinite(seen) || seen <= 0 || now - seen > PLAYER_TIMEOUT_MS) delete current.players[id];
      });
      if (!current.players[current.host]) current.host = Object.keys(current.players)[0] || uid;
      const existingPlayer = current.players[uid];
      const count = Object.keys(current.players).length;
      if (!existingPlayer && count >= MAX_PLAYERS) return;
      if (existingPlayer) {
        current.players[uid] = { ...existingPlayer, uid, name, lastSeen: now };
      } else {
        const spot = getPlayerStart(count);
        current.players[uid] = {
          uid, name, color: COLORS[count % COLORS.length], x: spot.x, y: spot.y,
          hp: 100, score: 0, alive: true, aim: 0, lastSeen: now
        };
      }
      return current;
    }, { applyLocally: false });
    const joinedRoom = tx.snapshot && tx.snapshot.val();
    if (!tx.committed) {
      if (!joinedRoom) throw new Error("The room was removed. Ask the host to create a new room.");
      if (joinedRoom.status !== "lobby") throw new Error("The match started before you could join.");
      const now = Date.now();
      const activeCount = Object.values(joinedRoom.players || {}).filter(player => {
        const seen = Number(player && player.lastSeen);
        return player && player.uid && Number.isFinite(seen) && seen > 0 && now - seen <= PLAYER_TIMEOUT_MS;
      }).length;
      if (activeCount >= MAX_PLAYERS) throw new Error("This room is full (4 active players). Ask someone to leave or try another room.");
      throw new Error("Firebase did not save your player slot. Check your connection and Realtime Database rules, then try again.");
    }
    if (!joinedRoom || !joinedRoom.players || !joinedRoom.players[uid]) throw new Error("Your player slot was not saved. Please try joining again.");
    joined = true;
    roomCode = code;
    isHost = joinedRoom.host === uid;
    // Disconnect cleanup is best-effort; the heartbeat timeout is the fallback.
    try { await onDisconnect(playerPath()).remove(); }
    catch (disconnectError) { console.warn("Could not register disconnect cleanup; presence timeout will clean up:", disconnectError); }
    startPresenceHeartbeat();
    listenToRoom();
    showScreen("lobbyScreen");
    if (isHost) startLobbyPruning();
  } catch (error) {
    if (!joined) { stopPresenceHeartbeat(); stopLobbyPruning(); roomCode = null; roomData = null; isHost = false; }
    message("homeMessage", readableError(error, "join"));
  } finally { $("joinBtn").disabled = false; }
}
function listenToRoom() {
  if (unsubscribeRoom) unsubscribeRoom();
  unsubscribeRoom = onValue(roomPath(), snapshot => {
    if (!snapshot.exists()) {
      roomData = null; stopGameLoop(); stopPresenceHeartbeat(); stopLobbyPruning();
      showScreen("homeScreen");
      message("homeMessage", "The room was closed or removed.");
      return;
    }
    roomData = snapshot.val();
    isHost = roomData.host === uid;
    $("copyCodeBtn").textContent = roomCode + " ⧉";
    $("gameRoomCode").textContent = roomCode;
    renderLobby(); renderScoreboard();
    if (!roomData.host || !roomData.players || !roomData.players[roomData.host]) recoverHostIfNeeded();
    if (roomData.status === "playing" || roomData.status === "finished") {
      stopLobbyPruning(); showScreen("gameScreen");
      if (roomData.status === "playing") startGameLoop(); else showWinner(roomData.winner);
    } else {
      if (isHost) startLobbyPruning(); else stopLobbyPruning();
      stopGameLoop(); $("gameOverlay").classList.add("hidden"); showScreen("lobbyScreen");
      if (!currentPlayer()) {
        stopPresenceHeartbeat();
        message("lobbyMessage", "Your player session is no longer active. Return home and rejoin with room code " + roomCode + ".");
      }
    }
  }, error => message("lobbyMessage", readableError(error, "listen")));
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
  if (!isHost) return;
  $("startBtn").disabled = true;
  try {
    const tx = await runTransaction(roomPath(), room => {
      if (!room || room.host !== uid || room.status !== "lobby") return;
      const now = Date.now();
      const players = room.players || {};
      Object.keys(players).forEach(id => {
        const p = players[id], seen = Number(p && p.lastSeen);
        if (!p || typeof p !== "object" || p.uid !== id || !Number.isFinite(seen) ||
            seen <= 0 || now - seen > PLAYER_TIMEOUT_MS) delete players[id];
      });
      const ids = Object.keys(players);
      if (ids.length < 2 || ids.length > MAX_PLAYERS) return;
      ids.forEach((id, i) => {
        const spot = getPlayerStart(i);
        players[id] = { ...players[id], x: spot.x, y: spot.y, hp: 100, score: 0, alive: true, aim: 0 };
      });
      room.players = players; room.status = "playing"; room.bullets = {};
      room.winner = null; room.startedAt = Date.now();
      return room;
    }, { applyLocally: false });
    const result = tx.snapshot && tx.snapshot.val();
    if (!tx.committed || !result || result.status !== "playing") throw new Error("At least 2 active players are required to start the match.");
  } catch (error) { message("lobbyMessage", readableError(error, "start")); }
  finally { $("startBtn").disabled = playerEntries().length < 2; }
}
async function leaveRoom() {
  stopGameLoop();
  if (unsubscribeRoom) { unsubscribeRoom(); unsubscribeRoom = null; }
  stopPresenceHeartbeat();
  stopLobbyPruning();
  try {
    if (roomCode && uid) {
      if (isHost) await remove(roomPath());
      else await remove(playerPath());
    }
  } catch (error) {
    message("homeMessage", readableError(error, "leave"));
  } finally {
    roomCode = null; roomData = null; isHost = false; hostSimulationBusy = false;
    showScreen("homeScreen");
  }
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
    if (currentPlayer()) update(playerPath(), { x, y, aim }).catch(error => console.warn("Player movement update failed:", error));
  }
  if (pointer.down && now - lastShot > 280) shoot(p, aim, now);
}
function shoot(p, aim, now) {
  if (!currentPlayer()) return;
  lastShot = now;
  const id = uid + "_" + now.toString(36) + "_" + Math.random().toString(36).slice(2,5);
  const bullet = { owner: uid, x: p.x + Math.cos(aim)*22, y: p.y + Math.sin(aim)*22, vx: Math.cos(aim)*8, vy: Math.sin(aim)*8, createdAt: Date.now() };
  localBullets.add(id);
  set(ref(db, "rooms/" + roomCode + "/bullets/" + id), bullet).catch(() => {});
}
async function hostSimulation() {
  if (!roomCode || hostSimulationBusy || !isHost) return;
  hostSimulationBusy = true;
  try {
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
    }, { applyLocally: false });
  } catch (error) {
    console.warn("Host game simulation failed:", error);
    message("gameMessage", readableError(error, "simulation"));
  } finally { hostSimulationBusy = false; }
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
  if (!isHost) { message("gameMessage", "Only the host can return the room to the lobby."); return; }
  try {
    const tx = await runTransaction(roomPath(), room => {
      if (!room || room.host !== uid || room.status !== "finished") return;
      const players = room.players || {};
      const ids = Object.keys(players);
      if (!ids.length || ids.length > MAX_PLAYERS) return;
      ids.forEach((id, i) => {
        const spot = getPlayerStart(i);
        players[id] = { ...players[id], x: spot.x, y: spot.y, hp: 100, score: 0, alive: true, aim: 0, lastSeen: Date.now() };
      });
      room.players = players; room.status = "lobby"; room.bullets = {}; room.winner = null;
      return room;
    }, { applyLocally: false });
    if (!tx.committed) throw new Error("The room could not return to the lobby. Refresh and try again.");
  } catch (error) {
    message("gameMessage", readableError(error, "back to lobby"));
  }
});
$("playerName").value = localStorage.getItem("shootoutName") || "";
$("playerName").addEventListener("change", e => localStorage.setItem("shootoutName",cleanName(e.target.value)));
function updateConnectionStatus() {
  if (authConnectionError) {
    setConnection(false, authConnectionError);
    return;
  }
  if (databaseConnectionError) {
    setConnection(false, databaseConnectionError);
    return;
  }
  if (!authReady) {
    setConnection(false, "Signing in to multiplayer…");
    return;
  }
  if (!firebaseConnected) {
    setConnection(false, "Connecting to database…");
    return;
  }
  setConnection(true, "Connected to multiplayer");
}

try {
  if (!configReady()) {
    setConnection(false, "Firebase setup required");
  } else {
    app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getDatabase(app);

    // Firebase Auth and Realtime Database are separate connections.
    // Report "Connected" only after both are ready.
    onValue(ref(db, ".info/connected"), snapshot => {
      firebaseConnected = snapshot.val() === true;
      databaseConnectionError = null;
      updateConnectionStatus();
    }, error => {
      firebaseConnected = false;
      databaseConnectionError = readableError(error, "connect");
      updateConnectionStatus();
      console.error("Firebase connection monitor failed:", error);
    });

    onAuthStateChanged(auth, user => {
      authReady = !!user;
      if (user) {
        uid = user.uid;
        authConnectionError = null;
      } else if (!startupAuthPromise) {
        authConnectionError = null;
      }
      updateConnectionStatus();
    }, error => {
      authReady = false;
      authConnectionError = readableError(error, "authenticate");
      updateConnectionStatus();
      console.error("Firebase authentication state failed:", error);
    });

    // Sign in immediately on page load instead of waiting for Create/Join.
    startupAuthPromise = (auth.currentUser ? Promise.resolve({ user: auth.currentUser }) : signInAnonymously(auth)).then(credential => {
      uid = credential.user.uid;
      authReady = true;
      authConnectionError = null;
      updateConnectionStatus();
      return credential;
    }).catch(error => {
      authReady = false;
      authConnectionError = readableError(error, "authenticate");
      updateConnectionStatus();
      console.error("Anonymous sign-in failed:", error);
      return null;
    });
    updateConnectionStatus();
  }
} catch (error) {
  setConnection(false, readableError(error, "initialize"));
  console.error("Firebase initialization failed:", error);
}
window.addEventListener("beforeunload", () => {
  if (unsubscribeRoom) unsubscribeRoom();
  stopGameLoop(); stopPresenceHeartbeat(); stopLobbyPruning();
});
