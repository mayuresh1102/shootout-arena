import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import { getDatabase, ref, set, get, update, remove, onValue, runTransaction } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-database.js";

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

const $ = id => document.getElementById(id);
const COLORS = ["#55e0d0", "#ff9c54", "#9e8bff", "#ff6685"];
const SPOTS = [[150,130],[810,130],[150,470],[810,470]];
const WORLD = { w: 960, h: 600 };
const MAX_PLAYERS = 4, TIMEOUT = 90000;
let auth, db, uid = null, roomCode = null, roomData = null, isHost = false;
let unsubscribeRoom = null, frameId = null, heartbeat = null;
let lastWrite = 0, lastTick = 0, lastShot = 0, busy = false, online = false, clockOffset = 0;
let keys = {}, pointer = { x: 480, y: 300, down: false }, touch = null;
const canvas = $("arena"), ctx = canvas.getContext("2d");

// All timestamps use Firebase server time, so a wrong device clock cannot evict players.
const serverNow = () => Date.now() + clockOffset;
const isStale = p => !p || !(serverNow() - p.lastSeen <= TIMEOUT);
const roomPath = (code = roomCode) => ref(db, "rooms/" + code);
const playerPath = () => ref(db, "rooms/" + roomCode + "/players/" + uid);
const playerEntries = (data = roomData) => Object.entries(data?.players || {}).filter(([id, p]) => p && p.uid === id);
const me = () => roomData?.players?.[uid];
const message = (id, text) => { $(id).textContent = text || ""; };
const cleanName = v => v.trim().replace(/[<>]/g, "").slice(0, 16) || "Player";
const fresh = i => ({ x: SPOTS[i % 4][0], y: SPOTS[i % 4][1], hp: 100, score: 0, alive: true, aim: 0 });
const newPlayer = (i) => ({ uid, name: cleanName($("playerName").value), color: COLORS[i % 4], ...fresh(i), lastSeen: serverNow() });

function showScreen(id) {
  ["homeScreen", "lobbyScreen", "gameScreen"].forEach(n => $(n).classList.toggle("hidden", n !== id));
}
function readableError(e) {
  const t = (String(e?.code || "") + " " + String(e?.message || e)).toLowerCase();
  if (t.includes("permission")) return "Firebase denied this action. Check Database rules and Anonymous sign-in.";
  if (t.includes("unauthorized-domain")) return "Add mayuresh1102.github.io to Firebase Authorized domains.";
  if (t.includes("operation-not-allowed")) return "Enable Anonymous sign-in in Firebase Authentication.";
  if (t.includes("network")) return "Network problem. Check your connection and retry.";
  return e?.message || "Something went wrong.";
}
async function ensureAuth() {
  uid = auth.currentUser?.uid || (await signInAnonymously(auth)).user.uid;
}

async function createRoom() {
  message("homeMessage");
  $("createBtn").disabled = true;
  try {
    await ensureAuth();
    for (let i = 0; i < 10; i++) {
      const code = Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, "X");
      const tx = await runTransaction(roomPath(code), current => {
        if (current) return;
        return { code, host: uid, status: "lobby", createdAt: serverNow(), players: { [uid]: newPlayer(0) } };
      }, { applyLocally: false });
      if (tx.committed) return enterRoom(code);
    }
    throw new Error("Could not create a room. Try again.");
  } catch (e) { message("homeMessage", readableError(e)); }
  finally { $("createBtn").disabled = false; }
}

async function joinRoom() {
  message("homeMessage");
  const code = $("roomCodeInput").value.trim().toUpperCase();
  if (code.length !== 6) return message("homeMessage", "Enter the 6-character room code.");
  $("joinBtn").disabled = true;
  try {
    await ensureAuth();
    if (!(await get(roomPath(code))).exists()) throw new Error("Room not found. Check the code.");
    let reason = "";
    const tx = await runTransaction(roomPath(code), room => {
      // First pass may see an empty local cache. Returning null (not undefined)
      // makes Firebase retry with the real server data instead of giving up.
      if (room === null) return null;
      reason = "";
      if (room.status !== "lobby") { reason = "This match has already started."; return; }
      const players = room.players || {};
      for (const id in players) if (players[id]?.uid !== id || isStale(players[id])) delete players[id];
      const count = Object.keys(players).length;
      if (!players[uid] && count >= MAX_PLAYERS) { reason = "This room is full (4 players)."; return; }
      const used = Object.values(players).map(p => p.color);
      const slot = COLORS.findIndex(c => !used.includes(c));
      players[uid] = players[uid] ? { ...players[uid], lastSeen: serverNow() } : newPlayer(Math.max(slot, 0));
      if (!players[room.host]) room.host = uid;
      room.players = players;
      return room;
    }, { applyLocally: false });
    if (!tx.committed || !tx.snapshot.val()?.players?.[uid]) throw new Error(reason || "Could not join. Please try again.");
    enterRoom(code);
  } catch (e) { message("homeMessage", readableError(e)); }
  finally { $("joinBtn").disabled = false; }
}

function beat() {
  if (roomCode && me()) update(playerPath(), { lastSeen: serverNow() }).catch(console.warn);
}
function enterRoom(code) {
  roomCode = code;
  showScreen("lobbyScreen");
  unsubscribeRoom = onValue(roomPath(), onRoom, e => message("lobbyMessage", readableError(e)));
  clearInterval(heartbeat);
  heartbeat = setInterval(() => { beat(); tidy(); }, 15000);
  beat();
}
function exitRoom(text) {
  unsubscribeRoom?.(); unsubscribeRoom = null;
  clearInterval(heartbeat); stopLoop();
  roomCode = roomData = null; isHost = false; busy = false;
  showScreen("homeScreen"); message("homeMessage", text);
}
// Replace a silent host, and let the host clear silent players from the lobby.
function tidy() {
  if (!roomData?.players || !me()) return;
  if (isStale(roomData.players[roomData.host])) {
    const next = playerEntries().filter(([, p]) => !isStale(p)).map(([id]) => id).sort()[0];
    if (next === uid) update(roomPath(), { host: uid }).catch(console.warn);
  } else if (isHost && roomData.status === "lobby") {
    for (const [id, p] of playerEntries()) if (isStale(p)) remove(ref(db, "rooms/" + roomCode + "/players/" + id)).catch(console.warn);
  }
}
function onRoom(snapshot) {
  if (!snapshot.exists()) return exitRoom("The room was closed.");
  roomData = snapshot.val();
  isHost = roomData.host === uid;
  $("copyCodeBtn").textContent = roomCode + " ⧉";
  $("gameRoomCode").textContent = roomCode;
  renderLobby(); renderScoreboard();
  if (roomData.status === "lobby") {
    stopLoop(); $("gameOverlay").classList.add("hidden"); showScreen("lobbyScreen");
    if (!me()) message("lobbyMessage", "You were disconnected. Leave and rejoin with code " + roomCode + ".");
  } else {
    showScreen("gameScreen");
    if (roomData.status === "playing") { $("gameOverlay").classList.add("hidden"); startLoop(); }
    else showWinner(roomData.winner);
  }
}
function renderLobby() {
  const entries = playerEntries();
  $("playerCount").textContent = entries.length + " / 4";
  $("lobbyPlayers").innerHTML = "";
  for (const [id, p] of entries) {
    const make = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; n.textContent = text; return n; };
    const row = make("div", "player-row", ""), info = make("div", "player-info", "");
    const avatar = make("div", "avatar", p.name.slice(0, 1).toUpperCase());
    avatar.style.background = p.color;
    info.append(make("strong", "", p.name), make("small", "", id === uid ? "You" : "Ready to play"));
    row.append(avatar, info, make("span", "host-tag", id === roomData.host ? "HOST" : ""));
    $("lobbyPlayers").append(row);
  }
  $("startBtn").classList.toggle("hidden", !isHost);
  $("startBtn").disabled = entries.length < 2;
  message("lobbyMessage", !isHost ? "Waiting for the host to start the match…" : entries.length < 2 ? "Waiting for at least one more player…" : "Your crew is ready. Start the match!");
}
function renderScoreboard() {
  $("scoreboardPlayers").innerHTML = "";
  for (const [id, p] of playerEntries().sort((a, b) => b[1].score - a[1].score)) {
    const make = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; n.textContent = text; return n; };
    const row = make("div", "score-row", ""), track = make("div", "hp-track", ""), fill = make("div", "hp-fill", "");
    fill.style.width = p.hp + "%"; fill.style.background = p.color;
    track.append(fill);
    row.append(make("strong", "", p.name + (id === uid ? " (YOU)" : "")), make("span", "", p.hp + " HP · " + p.score + " PTS"), track);
    $("scoreboardPlayers").append(row);
  }
}
async function startMatch() {
  const entries = playerEntries();
  if (!isHost || entries.length < 2) return;
  const changes = { status: "playing", bullets: null, winner: null };
  entries.forEach(([id], i) => {
    for (const [k, v] of Object.entries(fresh(i))) changes["players/" + id + "/" + k] = v;
  });
  try { await update(roomPath(), changes); }
  catch (e) { message("lobbyMessage", readableError(e)); }
}
async function backToLobby() {
  if (!isHost) return message("gameMessage", "Only the host can return to the lobby.");
  try { await update(roomPath(), { status: "lobby", bullets: null, winner: null }); }
  catch (e) { message("gameMessage", readableError(e)); }
}
async function leaveRoom() {
  const path = isHost ? roomPath() : playerPath();
  exitRoom();
  try { await remove(path); } catch (e) { message("homeMessage", readableError(e)); }
}
function showWinner(id) {
  stopLoop();
  const winner = roomData.players?.[id];
  $("winnerText").textContent = id === uid ? "VICTORY!" : winner ? winner.name + " WINS!" : "MATCH OVER";
  $("winnerSubtext").textContent = id === uid ? "You are the champion of this arena." : "Rematch soon?";
  $("gameOverlay").classList.remove("hidden");
}

function startLoop() { if (!frameId) frameId = requestAnimationFrame(loop); }
function stopLoop() { if (frameId) cancelAnimationFrame(frameId); frameId = null; }
function loop(now) {
  frameId = requestAnimationFrame(loop);
  if (roomData?.status !== "playing") return;
  movePlayer(now);
  if (isHost && now - lastTick > 55) { const dt = Math.min(now - lastTick, 100); lastTick = now; simulate(dt); }
  draw();
}
function movePlayer(now) {
  const p = me();
  if (!p?.alive) return;
  const aim = Math.atan2(pointer.y - p.y, pointer.x - p.x);
  if (pointer.down && now - lastShot > 280) shoot(p, aim, now);
  if (now - lastWrite <= 50) return;
  let dx = (keys.d || keys.ArrowRight ? 1 : 0) - (keys.a || keys.ArrowLeft ? 1 : 0) + (touch?.dx || 0);
  let dy = (keys.s || keys.ArrowDown ? 1 : 0) - (keys.w || keys.ArrowUp ? 1 : 0) + (touch?.dy || 0);
  const len = Math.hypot(dx, dy) || 1, step = 220 * Math.min(now - lastWrite, 100) / 1000;
  const x = Math.max(24, Math.min(WORLD.w - 24, p.x + dx / len * step));
  const y = Math.max(24, Math.min(WORLD.h - 24, p.y + dy / len * step));
  if (x !== p.x || y !== p.y || Math.abs(aim - p.aim) > .03) {
    lastWrite = now;
    update(playerPath(), { x, y, aim }).catch(console.warn);
  }
}
function shoot(p, aim, now) {
  lastShot = now;
  const id = uid + "_" + Math.random().toString(36).slice(2, 9);
  set(ref(db, "rooms/" + roomCode + "/bullets/" + id), {
    owner: uid, x: p.x + Math.cos(aim) * 22, y: p.y + Math.sin(aim) * 22,
    vx: Math.cos(aim) * 8, vy: Math.sin(aim) * 8, createdAt: serverNow()
  }).catch(console.warn);
}
// Host-only. Uses update() on changed fields: a whole-room transaction gets
// cancelled whenever the host also writes its own movement or bullets.
async function simulate(dt) {
  if (busy) return;
  busy = true;
  const players = structuredClone(roomData.players || {}), changes = {};
  for (const [id, b] of Object.entries(roomData.bullets || {})) {
    let { x, y } = b, gone = serverNow() - b.createdAt > 2200;
    const steps = Math.ceil(dt / 16);
    for (let s = 0; s < steps && !gone; s++) {
      x += b.vx * dt / 16 / steps; y += b.vy * dt / 16 / steps;
      gone = x < 0 || x > WORLD.w || y < 0 || y > WORLD.h;
      const hit = Object.entries(players).find(([pid, p]) => pid !== b.owner && p.alive && Math.hypot(p.x - x, p.y - y) < 22);
      if (!hit) continue;
      const [pid, p] = hit;
      p.hp = Math.max(0, p.hp - 25); p.alive = p.hp > 0; gone = true;
      changes["players/" + pid + "/hp"] = p.hp;
      changes["players/" + pid + "/alive"] = p.alive;
      if (!p.alive && players[b.owner]) changes["players/" + b.owner + "/score"] = ++players[b.owner].score;
    }
    if (gone) changes["bullets/" + id] = null;
    else { changes["bullets/" + id + "/x"] = x; changes["bullets/" + id + "/y"] = y; }
  }
  const alive = Object.entries(players).filter(([id, p]) => p.uid === id && p.alive && !isStale(p));
  if (alive.length <= 1) { changes.status = "finished"; changes.winner = alive[0]?.[0] || null; }
  try { if (Object.keys(changes).length) await update(roomPath(), changes); }
  catch (e) { message("gameMessage", readableError(e)); }
  finally { busy = false; }
}
function circle(x, y, r, color) { ctx.beginPath(); ctx.fillStyle = color; ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); }
function draw() {
  ctx.fillStyle = "#0b1422"; ctx.fillRect(0, 0, WORLD.w, WORLD.h);
  ctx.strokeStyle = "#1b2b40"; ctx.lineWidth = 1;
  for (let x = 0; x <= WORLD.w; x += 40) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, WORLD.h); ctx.stroke(); }
  for (let y = 0; y <= WORLD.h; y += 40) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(WORLD.w, y); ctx.stroke(); }
  for (const b of Object.values(roomData.bullets || {})) circle(b.x, b.y, 5, "#ffe18b");
  for (const [id, p] of playerEntries()) {
    ctx.globalAlpha = p.alive ? 1 : .25;
    ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.aim); ctx.fillStyle = p.color; ctx.fillRect(2, -5, 27, 10); ctx.restore();
    circle(p.x, p.y, 15, p.color);
    ctx.lineWidth = id === uid ? 4 : 2; ctx.strokeStyle = id === uid ? "#fff" : "#07101c"; ctx.stroke();
    ctx.fillStyle = "#fff"; ctx.font = "bold 11px system-ui"; ctx.textAlign = "center"; ctx.fillText(p.name.slice(0, 9), p.x, p.y - 25);
    ctx.fillStyle = "#263247"; ctx.fillRect(p.x - 17, p.y + 21, 34, 4);
    ctx.fillStyle = "#55e0d0"; ctx.fillRect(p.x - 17, p.y + 21, 34 * p.hp / 100, 4);
  }
  ctx.globalAlpha = 1;
}
function point(e) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) * WORLD.w / r.width, y: (e.clientY - r.top) * WORLD.h / r.height };
}
const keyName = e => e.key.length === 1 ? e.key.toLowerCase() : e.key;
window.addEventListener("keydown", e => {
  if (e.target?.tagName === "INPUT") return; // allow spaces in names
  if (e.key.startsWith("Arrow") || e.key === " ") e.preventDefault();
  keys[keyName(e)] = true;
});
window.addEventListener("keyup", e => { keys[keyName(e)] = false; });
window.addEventListener("blur", () => { keys = {}; });
canvas.addEventListener("pointerdown", e => {
  canvas.setPointerCapture(e.pointerId);
  pointer = { ...point(e), down: true };
  if (e.pointerType === "touch") touch = { sx: e.clientX, sy: e.clientY, dx: 0, dy: 0 };
});
canvas.addEventListener("pointermove", e => {
  pointer = { ...point(e), down: pointer.down };
  if (touch) { touch.dx = Math.max(-1, Math.min(1, (e.clientX - touch.sx) / 70)); touch.dy = Math.max(-1, Math.min(1, (e.clientY - touch.sy) / 70)); }
});
const release = () => { pointer.down = false; touch = null; };
canvas.addEventListener("pointerup", release);
canvas.addEventListener("pointercancel", release);
$("createBtn").addEventListener("click", createRoom);
$("joinBtn").addEventListener("click", joinRoom);
$("startBtn").addEventListener("click", startMatch);
$("backLobbyBtn").addEventListener("click", backToLobby);
$("leaveLobbyBtn").addEventListener("click", leaveRoom);
$("leaveGameBtn").addEventListener("click", leaveRoom);
$("roomCodeInput").addEventListener("input", e => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6); });
$("copyCodeBtn").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(roomCode); message("lobbyMessage", "Room code copied!"); }
  catch { message("lobbyMessage", "Room code: " + roomCode); }
});
$("playerName").value = localStorage.getItem("shootoutName") || "";
$("playerName").addEventListener("change", e => localStorage.setItem("shootoutName", cleanName(e.target.value)));

function status(ok, text) { $("connectionDot").style.background = ok ? "#55e0d0" : "#ff9c54"; $("connectionText").textContent = text; }
const showStatus = () => status(online && !!uid, online && uid ? "Connected to multiplayer" : "Connecting…");
try {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app); db = getDatabase(app);
  onValue(ref(db, ".info/connected"), s => { online = s.val() === true; showStatus(); if (online) beat(); });
  onValue(ref(db, ".info/serverTimeOffset"), s => { clockOffset = s.val() || 0; });
  onAuthStateChanged(auth, user => { uid = user?.uid || null; showStatus(); });
  signInAnonymously(auth).catch(e => status(false, readableError(e)));
} catch (e) { status(false, readableError(e)); }
